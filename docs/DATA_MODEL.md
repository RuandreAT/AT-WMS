# AT-WMS data model

Database: `agri_wms` on MongoDB (Atlas in production, a local replica set for development).

This document explains how the data is organised and why. The field-by-field reference at the end is generated from the code (`src/db/schema.ts`) with `npm run docs:data-model`, so it always matches what the database enforces.

## Design rules

| Rule | How it is enforced |
|---|---|
| **The database refuses bad data, whatever wrote it** | Every collection has a `$jsonSchema` validator with `validationLevel: strict` and `validationAction: error`. Identity, references, status values and quantities ≥ 0 are pinned down; optional fields can be added without a migration. |
| **Schema lives in code and is applied by migration** | `src/db/schema.ts` defines each collection's validator and indexes. `src/db/migrate.ts` creates missing collections, re-applies validators with `collMod` and creates missing indexes. It is idempotent and records each run in `migrations`. Run it with `npm run db:migrate` or the `/setup` page. |
| **Every stock movement is atomic** | Stock changes run inside a multi-document transaction (`withTransaction`). Either the LPN, the lot totals, the ledger row and the audit entry all change, or none do. |
| **Every stock movement is recorded, once, for ever** | `inventory_transactions` is an append-only ledger: one row per movement with the signed quantity change, from and to locations, status change, reference document and user. Rows are never updated or deleted. The sum of a live LPN's ledger rows equals its quantity (a shipped LPN keeps its quantity as the record of what left; its ledger nets to zero). |
| **No lost updates when two people scan the same pallet** | `lpns`, `lots`, `purchase_orders`, `qc_inspections` and `production_orders` carry a `version` number. Every update matches on the version it read and increments it; a stale write fails and the user is asked to retry. Two simultaneous picks of one pallet: exactly one succeeds (covered by a test). |
| **Multi-site from day one** | Every operational document has `siteId`, and it leads every compound index. Users are scoped to sites (`siteIds` or `allSites`). |
| **Human-readable numbers, never reused** | All document numbers come from the `counters` collection with an atomic `findOneAndUpdate` + `$inc`. |
| **Quantities in one unit per item** | Stored in the item's base unit (kg, L or EA), rounded to 0.001. `src/domain/uom.ts` converts kg ↔ L using the item's specific gravity (recipes in kg can draw liquid stock in L). |
| **History is never lost** | Master data is never hard-deleted: it gets `active: false`. Every change of significance is written to `audit_logs` with the user, time, IP address and before/after details. QC records, samples and the ledger are kept for at least 2 years (no TTL). |

## Document numbers

| Document | Format | Example |
|---|---|---|
| LPN (licence plate) | `LPN-<site>-<8 digits>` | `LPN-AUDB-00001234` |
| Internal AT batch | `<site>-<R\|B\|F>-<yyMMdd>-<seq>` (R raw, B bulk, F finished goods) | `AUDB-R-261211-001` |
| Goods receipt | `GRN-<site>-<6 digits>` | `GRN-AUDB-000001` |
| QC inspection | `QCI-<site>-<6 digits>` | `QCI-AUDB-000001` |
| Sample (logbook) | `INC_<site code with _>_<4 digits>`, as on the QC-INC form | `INC_AU_DB_0001` |
| Production order | `MO-<site>-<6 digits>` | `MO-AUDB-000001` |
| Sales order / shipment | `SO-…`, `SHP-…` | `SO-AUDB-000001` |
| Task | `T-<site>-<7 digits>` | `T-AUDB-0000006` |

Finished goods keep the batch number of the blend they were filled from, so the number on a 20 L can is the number of the tank batch.

## How the collections relate

```
suppliers ─┐                                     customers ─┐
items ─────┼─► purchase_orders ─► receipts ─► lots ─► lpns ─┼─► sales_orders ─► shipments
qc_specs ──┘         ▲  (lines)       │        │ ▲     │    │
                     │                ▼        │ │     ▼
       inbound_shipments        qc_inspections │ │  inventory_transactions (ledger)
                                qc_samples     │ │  holds, tasks, cycle_counts
                                attachments    │ │
recipes ─► production_orders ─► genealogy ─────┘ └── (input lot/LPN → output lot/LPN)
locations (site › zone › aisle › rack › level › bin) hold every LPN
```

- **Lot** (`lots`) is the AT batch: one per receipt line or per production batch. It carries the supplier, supplier batch, PO, dates and the **QC status**, which is the status that matters.
- **LPN** (`lpns`) is one physical unit with a label: a pallet, bag, drum, IBC or pallet of cans. It belongs to one lot, sits in one location, and copies the lot's QC status so the gate can be checked with one read. A lot status change updates all of its LPNs in the same transaction.
- **Genealogy** (`genealogy`) has one edge per consumption or fill: input lot/LPN → output lot/LPN with quantity and the production order. Traceability walks these edges with `$graphLookup` both ways (raw → bulk → finished goods → shipments, and back).

## Status lifecycles

**Lot QC status** (the gate reads this):

```
QUARANTINE ──inspection passes + release e-signature──► RELEASED
     ├──reject──► REJECTED
     └──put on hold──► ON_HOLD ──release / reject──► …
RELEASED / QUARANTINE / ON_HOLD ──expiry date passed (nightly job)──► EXPIRED
```

Separately, **holds** (`holds`) can be placed on a lot, an LPN or a location at any time, for example while a complaint is investigated. Each active hold adds 1 to the target's `holdCount`; anything with a hold count above zero is blocked by the gate whatever its QC status, and several holds can be active at once. Releasing the last hold makes it usable again.

Release under concession (a failed check) is QC Manager only, with a written reason. With the site setting `separateReleaser` on, the inspector cannot also release.

**LPN status:** `RECEIVED` (on the dock) → `STORED` → `STAGED` (at production staging or dispatch; production stages whole pallets, with each order's share in `reservations`, and they return to `STORED` afterwards on the same LPN) → `CONSUMED` / `SHIPPED`; `IN_PROCESS` for the bulk in a tank; `EMPTY` after a split, merge or adjustment to zero; `VOID` if created in error.

**Purchase order:** `OPEN` → `CONFIRMED` → `IN_TRANSIT` → `AT_PORT` → `CUSTOMS` → `ARRIVED` → `PARTIALLY_RECEIVED` → `RECEIVED` → `CLOSED` (or `CANCELLED`). Each change is also a dated milestone in `milestones`, used for on-time reporting.

**Production order:** `PLANNED` → `RELEASED` (FEFO allocation, pick tasks) → `IN_PROGRESS` (first material in the tank) → `MIXED` (operator sign-off) → `VERIFIED` (supervisor, a different person, password signature; a supervisor can let a short line, a missing or failed check, or the four-eyes rule through as a recorded deviation in `deviations`) → `FILLING` → `COMPLETED` (or `CANCELLED`).

**Sales order:** `OPEN` → `ALLOCATED` → `PICKING` → `PICKED` → `SHIPPED` (or `CANCELLED`).

## The QC gate

`src/domain/qc-gate.ts` is the single function every stock-taking path calls: allocation, the pick scan, staging, adding to a tank and shipping. It returns one of these codes, or OK:

| Code | Meaning |
|---|---|
| `LOT_QUARANTINE` | QC has not released the batch |
| `LOT_ON_HOLD`, `LPN_ON_HOLD` | An active hold on the batch, the LPN or its location |
| `LOT_REJECTED` | QC rejected the batch |
| `LOT_EXPIRED`, `RETEST_DUE` | Past expiry, or past the retest date |
| `LOCATION_BLOCKED` | The LPN is in a blocked location |
| `WRONG_ITEM`, `WRONG_SITE` | Not the material the order needs, or another site's stock |
| `LPN_NOT_AVAILABLE`, `INSUFFICIENT_QTY` | Already consumed/shipped/allocated, or not enough left |

A refused scan changes nothing and writes a `SCAN_BLOCKED` entry to `audit_logs` (user, LPN, code, action). Blocked scans show on the dashboard and under Quality › Blocked scans. Allocation is FEFO (first expiry, then first received) over RELEASED lots with no active hold. Quarantined stock may be moved, never used.

## Site settings (`settings`)

| Setting | Default | Effect |
|---|---|---|
| `overReceiptTolerancePct` | 5 | How far a receipt may exceed the PO line |
| `separateReleaser` | false | The inspector may not release their own inspection |
| `enforceQuarantineZone` | false | Unreleased stock may only be put away in QUARANTINE locations |
| `allowLotSubstitution` | true | A picker may scan a different released lot of the same item (FEFO is still suggested) |
| `adjustmentApprovalPct` | 5 | Adjustments larger than this percentage need a user with adjustment approval (site manager) |
| `retentionYears` | 2 | Retention samples are kept this long |
| `expiryWarningDays` | 60 | Shown on the dashboard as expiring |
| `consumeTolerancePct` | 2 | Minimum tolerance when adding to a tank (a recipe line can allow more) |

## Collection reference

<!-- reference:start -->

_Generated from `src/db/schema.ts` by `npm run docs:data-model`. Do not edit by hand._

### `sites`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `code` | string `^[A-Z]{2}-[A-Z0-9]{2,4}$` | yes |
| `shortCode` | string `^[A-Z0-9]{3,6}$` | yes |
| `name` | string | yes |
| `country` | string | yes |
| `region` | string |  |
| `timezone` | string | yes |
| `active` | bool | yes |
| `isPilot` | bool |  |
| `createdAt` | date | yes |
| `updatedAt` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `code_unique` | `{"code":1}` | unique |
| `shortCode_unique` | `{"shortCode":1}` | unique |

### `locations`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string `^[A-Z0-9][A-Z0-9-]{1,39}$` | yes |
| `name` | string | yes |
| `type` | RECEIVING \| QUARANTINE \| STORAGE \| DG_BUND \| BULK \| STAGING \| TANK \| FILLING \| FG \| DISPATCH \| REJECT \| RETENTION | yes |
| `zone` | string | yes |
| `dgGroupsAllowed` | array of ACID \| ALKALI \| OXIDISER \| FLAMMABLE \| TOXIC \| GENERAL | yes |
| `maxLpns` | number ≥ 1 \| null |  |
| `capacityQty` | number ≥ 0 \| null |  |
| `pickable` | bool | yes |
| `blocked` | bool | yes |
| `holdCount` | number ≥ 0 | yes |
| `sequence` | number | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_type_seq` | `{"siteId":1,"type":1,"active":1,"sequence":1}` |  |
| `site_zone` | `{"siteId":1,"zone":1}` |  |

### `items`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `code` | string | yes |
| `name` | string | yes |
| `type` | RAW \| PACKAGING \| BULK \| FG | yes |
| `baseUom` | kg \| L \| EA | yes |
| `specificGravity` | number ≥ 0 | yes |
| `qcRequired` | bool | yes |
| `shelfLifeDays` | number ≥ 0 \| null |  |
| `retestDays` | number ≥ 0 \| null |  |
| `dgGroup` | ACID \| ALKALI \| OXIDISER \| FLAMMABLE \| TOXIC \| GENERAL | yes |
| `reorderPoint` | number ≥ 0 \| null |  |
| `packSize` | number ≥ 0 \| null |  |
| `dataFlags` | array of string | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `code_unique` | `{"code":1}` | unique |
| `type_active_name` | `{"type":1,"active":1,"name":1}` |  |
| `item_text` | `{"name":"text","code":"text"}` |  |

### `qc_specs`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `itemId` | objectId | yes |
| `itemCode` | string | yes |
| `version` | number ≥ 1 | yes |
| `status` | DRAFT \| APPROVED \| SUPERSEDED | yes |
| `defaultTolerancePct` | number ≥ 0 | yes |
| `parameters` | array of object {code, name, unit, kind} | yes |
| `effectiveFrom` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `item_version_unique` | `{"itemId":1,"version":-1}` | unique |
| `item_status` | `{"itemId":1,"status":1}` |  |

### `suppliers`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `code` | string | yes |
| `name` | string | yes |
| `status` | APPROVED \| CONDITIONAL \| PENDING \| BLOCKED | yes |
| `coaRequired` | bool | yes |
| `approvedItemIds` | array of objectId | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `code_unique` | `{"code":1}` | unique |
| `name` | `{"name":1}` |  |

### `customers`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `code` | string | yes |
| `name` | string | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `code_unique` | `{"code":1}` | unique |

### `container_types`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `code` | string `^[A-Z0-9_]{2,20}$` | yes |
| `name` | string | yes |
| `capacity` | number ≥ 0 | yes |
| `uom` | kg \| L \| EA | yes |
| `isBulk` | bool | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `code_unique` | `{"code":1}` | unique |

### `recipes`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `code` | string | yes |
| `name` | string | yes |
| `productItemId` | objectId | yes |
| `version` | number ≥ 1 | yes |
| `status` | DRAFT \| APPROVED \| SUPERSEDED | yes |
| `batchSize` | number ≥ 0 | yes |
| `batchUom` | kg \| L \| EA | yes |
| `components` | array of object {seq, itemId, itemCode, qty, uom, tolerancePct} | yes |
| `checks` | array of object {code, name} | yes |

| Index | Keys | Options |
|---|---|---|
| `code_version_unique` | `{"code":1,"version":-1}` | unique |
| `product_status` | `{"productItemId":1,"status":1}` |  |

### `reason_codes`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `category` | ADJUSTMENT \| HOLD \| REJECT \| COUNT \| UNPLANNED_RECEIPT \| MOVE \| SCRAP \| DEVIATION | yes |
| `code` | string | yes |
| `description` | string | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `category_code_unique` | `{"category":1,"code":1}` | unique |

### `settings`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `overReceiptTolerancePct` | number ≥ 0 | yes |
| `separateReleaser` | bool | yes |
| `enforceQuarantineZone` | bool | yes |
| `allowLotSubstitution` | bool | yes |
| `adjustmentApprovalPct` | number ≥ 0 | yes |
| `retentionYears` | number ≥ 1 | yes |
| `expiryWarningDays` | number ≥ 0 | yes |
| `consumeTolerancePct` | number ≥ 0 | yes |

| Index | Keys | Options |
|---|---|---|
| `site_unique` | `{"siteId":1}` | unique |

### `purchase_orders`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `poNumber` | string | yes |
| `supplierId` | objectId | yes |
| `supplierName` | string | yes |
| `status` | OPEN \| CONFIRMED \| IN_TRANSIT \| AT_PORT \| CUSTOMS \| ARRIVED \| PARTIALLY_RECEIVED \| RECEIVED \| CLOSED \| CANCELLED | yes |
| `orderDate` | date | yes |
| `eta` | date \| null |  |
| `etd` | date \| null |  |
| `shippingMode` | SEA \| AIR \| ROAD \| RAIL \| null |  |
| `lines` | array of object {lineNo, itemId, itemCode, qtyOrdered, uom, qtyReceived, qtyRejected, status} | yes |
| `milestones` | array of object {type, at, by} | yes |
| `source` | MANUAL \| IMPORT | yes |
| `version` | number ≥ 0 | yes |

| Index | Keys | Options |
|---|---|---|
| `site_po_unique` | `{"siteId":1,"poNumber":1}` | unique |
| `site_status_eta` | `{"siteId":1,"status":1,"eta":1}` |  |
| `supplier_date` | `{"supplierId":1,"orderDate":-1}` |  |
| `line_item` | `{"lines.itemId":1}` |  |

### `inbound_shipments`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `mode` | SEA \| AIR \| ROAD \| RAIL | yes |
| `status` | BOOKED \| IN_TRANSIT \| AT_PORT \| CUSTOMS \| ARRIVED | yes |
| `poIds` | array of objectId | yes |
| `events` | array of object {type, at, by} | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_status_eta` | `{"siteId":1,"status":1,"eta":1}` |  |
| `po` | `{"poIds":1}` |  |

### `receipts`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `poId` | objectId \| null |  |
| `supplierId` | objectId | yes |
| `deliveryNote` | string | yes |
| `checks` | object {deliveryNoteMatch, productMatch, supplierMatch} | yes |
| `lines` | array of object {lineNo, itemId, lotId, lotCode, supplierBatch, qty, uom, lpnIds} | yes |
| `receivedBy` | object {userId, name, at} | yes |
| `createdAt` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_date` | `{"siteId":1,"createdAt":-1}` |  |
| `po` | `{"poId":1}` |  |

### `lots`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `itemId` | objectId | yes |
| `itemCode` | string | yes |
| `itemType` | RAW \| PACKAGING \| BULK \| FG | yes |
| `origin` | RECEIPT \| PRODUCTION | yes |
| `supplierBatch` | string \| null |  |
| `expiryDate` | date \| null |  |
| `retestDate` | date \| null |  |
| `receivedAt` | date | yes |
| `qcStatus` | QUARANTINE \| RELEASED \| REJECTED \| ON_HOLD \| EXPIRED | yes |
| `coaReceived` | bool | yes |
| `holdCount` | number ≥ 0 | yes |
| `qtyReceived` | number ≥ 0 | yes |
| `uom` | kg \| L \| EA | yes |
| `statusHistory` | array of object {status, at, by} | yes |
| `version` | number ≥ 0 | yes |

| Index | Keys | Options |
|---|---|---|
| `site_item_code_unique` | `{"siteId":1,"itemId":1,"code":1}` | unique |
| `site_code` | `{"siteId":1,"code":1}` |  |
| `fefo` | `{"siteId":1,"itemId":1,"qcStatus":1,"expiryDate":1,"receivedAt":1}` |  |
| `site_qc_queue` | `{"siteId":1,"qcStatus":1,"receivedAt":1}` |  |
| `supplier_batch` | `{"supplierBatch":1}` |  |
| `po` | `{"poId":1}` |  |
| `production_order` | `{"productionOrderId":1}` | sparse |

### `lpns`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string `^LPN-[A-Z0-9]{3,6}-[0-9]{8}$` | yes |
| `itemId` | objectId | yes |
| `lotId` | objectId | yes |
| `lotCode` | string | yes |
| `qty` | number ≥ 0 | yes |
| `uom` | kg \| L \| EA | yes |
| `allocatedQty` | number ≥ 0 | yes |
| `locationId` | objectId | yes |
| `locationCode` | string | yes |
| `status` | RECEIVED \| STORED \| STAGED \| IN_PROCESS \| CONSUMED \| SHIPPED \| EMPTY \| VOID | yes |
| `qcStatus` | QUARANTINE \| RELEASED \| REJECTED \| ON_HOLD \| EXPIRED | yes |
| `holdCount` | number ≥ 0 | yes |
| `parentLpnId` | objectId \| null |  |
| `source` | RECEIPT \| PRODUCTION \| FILL \| SPLIT | yes |
| `version` | number ≥ 0 | yes |
| `itemCode` | any | yes |

| Index | Keys | Options |
|---|---|---|
| `code_unique` | `{"code":1}` | unique |
| `site_item_status` | `{"siteId":1,"itemId":1,"status":1,"qcStatus":1}` |  |
| `site_location` | `{"siteId":1,"locationId":1,"status":1}` |  |
| `lot_status` | `{"lotId":1,"status":1}` |  |
| `parent` | `{"parentLpnId":1}` | sparse |

### `inventory_transactions`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `type` | RECEIVE \| PUTAWAY \| MOVE \| PICK \| SPLIT \| MERGE \| CONSUME \| PRODUCE \| FILL \| SHIP \| ADJUST \| COUNT \| STATUS \| VOID | yes |
| `lpnId` | objectId \| null |  |
| `lotId` | objectId \| null |  |
| `qtyDelta` | number | yes |
| `qtyAfter` | number \| null |  |
| `userId` | objectId | yes |
| `userName` | string | yes |
| `at` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `lpn_time` | `{"lpnId":1,"at":-1}` |  |
| `lot_time` | `{"lotId":1,"at":-1}` |  |
| `site_time` | `{"siteId":1,"at":-1}` |  |
| `site_type_time` | `{"siteId":1,"type":1,"at":-1}` |  |
| `ref` | `{"refId":1}` | sparse |

### `holds`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `targetType` | LOT \| LPN \| LOCATION | yes |
| `targetId` | objectId | yes |
| `targetCode` | string | yes |
| `reasonCode` | string | yes |
| `status` | ACTIVE \| RELEASED | yes |
| `placedBy` | object {userId, name, at} | yes |
| `releasedBy` | object {userId, name, at} \| null |  |

| Index | Keys | Options |
|---|---|---|
| `site_status` | `{"siteId":1,"status":1,"createdAt":-1}` |  |
| `target_status` | `{"targetId":1,"status":1}` |  |

### `tasks`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `type` | PUTAWAY \| PICK \| MOVE \| COUNT \| REPLENISH | yes |
| `status` | OPEN \| IN_PROGRESS \| DONE \| CANCELLED | yes |
| `priority` | number ≥ 1 | yes |
| `qty` | number ≥ 0 \| null |  |
| `qtyDone` | number ≥ 0 | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_queue` | `{"siteId":1,"status":1,"type":1,"priority":1,"createdAt":1}` |  |
| `ref_status` | `{"refId":1,"status":1}` |  |
| `lpn_status` | `{"lpnId":1,"status":1}` |  |

### `cycle_counts`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `status` | OPEN \| COUNTED \| APPROVED \| CANCELLED | yes |
| `blind` | bool | yes |
| `locationIds` | array of objectId | yes |
| `lines` | array of object {locationId, locationCode, expectedQty} | yes |
| `createdBy` | object {userId, name, at} | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_status` | `{"siteId":1,"status":1}` |  |

### `qc_inspections`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `type` | INCOMING \| IN_PROCESS \| FG \| DISPATCH | yes |
| `status` | PENDING \| IN_PROGRESS \| COMPLETED | yes |
| `lotId` | objectId | yes |
| `itemId` | objectId | yes |
| `qty` | number ≥ 0 |  |
| `delivery` | object | yes |
| `packaging` | object | yes |
| `results` | array of object {code, name, kind} | yes |
| `outcome` | PASS \| FAIL \| INCOMPLETE | yes |
| `failures` | array of string | yes |
| `decision` | RELEASED \| REJECTED \| ON_HOLD \| null |  |
| `version` | number ≥ 0 | yes |
| `lotCode` | any | yes |
| `itemCode` | any | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_queue` | `{"siteId":1,"status":1,"createdAt":1}` |  |
| `lot` | `{"lotId":1}` |  |

### `qc_samples`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `type` | RETENTION \| TEST | yes |
| `stage` | INCOMING \| PRODUCTION \| FG | yes |
| `lotId` | objectId | yes |
| `itemId` | objectId | yes |
| `amount` | number ≥ 0 | yes |
| `unit` | string | yes |
| `takenBy` | object {userId, name, at} | yes |
| `retainUntil` | date | yes |
| `disposedAt` | date \| null |  |
| `createdAt` | date | yes |
| `lotCode` | any | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `lot` | `{"lotId":1}` |  |
| `site_retention_due` | `{"siteId":1,"disposedAt":1,"retainUntil":1}` |  |

### `attachments`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `kind` | COA \| PHOTO \| DOCUMENT | yes |
| `entityType` | LOT \| INSPECTION \| RECEIPT \| SHIPMENT \| PRODUCTION_ORDER | yes |
| `entityId` | objectId | yes |
| `fileName` | string | yes |
| `contentType` | string | yes |
| `size` | number ≥ 0 | yes |
| `url` | string | yes |
| `uploadedBy` | object {userId, name, at} | yes |
| `createdAt` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `entity` | `{"entityType":1,"entityId":1}` |  |

### `production_orders`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `status` | PLANNED \| RELEASED \| IN_PROGRESS \| MIXED \| VERIFIED \| FILLING \| COMPLETED \| CANCELLED | yes |
| `recipeId` | objectId | yes |
| `recipeVersion` | number ≥ 1 | yes |
| `productItemId` | objectId | yes |
| `plannedQty` | number ≥ 0 | yes |
| `uom` | kg \| L \| EA | yes |
| `tankLocationId` | objectId | yes |
| `stagingLocationId` | objectId | yes |
| `plannedDate` | date | yes |
| `lines` | array of object {seq, itemId, itemCode, requiredQty, uom, allocatedQty, pickedQty, consumedQty} | yes |
| `checks` | array of object | yes |
| `fills` | array of object | yes |
| `events` | array of object {status, at, by} | yes |
| `createdBy` | object {userId, name, at} | yes |
| `version` | number ≥ 0 | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_status_date` | `{"siteId":1,"status":1,"plannedDate":1}` |  |
| `tank_status` | `{"tankLocationId":1,"status":1}` |  |
| `bulk_lot` | `{"bulkLotId":1}` | sparse |

### `genealogy`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `inputLotId` | objectId | yes |
| `outputLotId` | objectId | yes |
| `inputLpnId` | objectId \| null |  |
| `outputLpnId` | objectId \| null |  |
| `qty` | number ≥ 0 | yes |
| `uom` | kg \| L \| EA | yes |
| `kind` | CONSUME \| FILL | yes |
| `refType` | PRODUCTION_ORDER | yes |
| `refId` | objectId | yes |
| `at` | date | yes |
| `inputLotCode` | any | yes |
| `outputLotCode` | any | yes |

| Index | Keys | Options |
|---|---|---|
| `input_lot` | `{"inputLotId":1}` |  |
| `output_lot` | `{"outputLotId":1}` |  |
| `input_lpn` | `{"inputLpnId":1}` | sparse |
| `output_lpn` | `{"outputLpnId":1}` | sparse |
| `ref` | `{"refId":1}` |  |

### `sales_orders`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `customerId` | objectId | yes |
| `status` | OPEN \| ALLOCATED \| PICKING \| PICKED \| SHIPPED \| CANCELLED | yes |
| `lines` | array of object {lineNo, itemId, itemCode, qty, uom, allocatedQty, pickedQty, shippedQty} | yes |
| `createdBy` | object {userId, name, at} | yes |
| `version` | number ≥ 0 | yes |
| `customerName` | any | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `site_status_date` | `{"siteId":1,"status":1,"requiredDate":1}` |  |
| `customer` | `{"customerId":1}` |  |

### `shipments`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `code` | string | yes |
| `salesOrderId` | objectId | yes |
| `customerId` | objectId | yes |
| `lpns` | array of object {lpnId, lpnCode, lotId, lotCode, qty} | yes |
| `checklist` | object | yes |
| `approvedBy` | object {userId, name, at} | yes |
| `shippedBy` | object {userId, name, at} | yes |
| `shippedAt` | date | yes |
| `customerName` | any | yes |

| Index | Keys | Options |
|---|---|---|
| `site_code_unique` | `{"siteId":1,"code":1}` | unique |
| `lot` | `{"lpns.lotId":1}` |  |
| `lpn` | `{"lpns.lpnId":1}` |  |
| `customer_date` | `{"customerId":1,"shippedAt":-1}` |  |

### `users`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `username` | string `^[a-z0-9][a-z0-9._-]{2,39}$` | yes |
| `name` | string | yes |
| `role` | ADMIN \| SITE_MANAGER \| WAREHOUSE_OPERATOR \| QC_INSPECTOR \| QC_MANAGER \| PRODUCTION_OPERATOR \| PRODUCTION_SUPERVISOR \| VIEWER | yes |
| `siteIds` | array of objectId | yes |
| `allSites` | bool | yes |
| `passwordHash` | string `^scrypt\$` | yes |
| `mustChangePassword` | bool | yes |
| `active` | bool | yes |

| Index | Keys | Options |
|---|---|---|
| `username_unique` | `{"username":1}` | unique |

### `sessions`

| Field | Type | Required |
|---|---|---|
| `_id` | string | yes |
| `userId` | objectId | yes |
| `siteId` | objectId \| null |  |
| `createdAt` | date | yes |
| `expiresAt` | date | yes |
| `lastSeenAt` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `user` | `{"userId":1}` |  |
| `expiry_ttl` | `{"expiresAt":1}` | TTL 0s |

### `throttle`

| Field | Type | Required |
|---|---|---|
| `_id` | string | yes |
| `count` | number | yes |
| `expiresAt` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `expiry_ttl` | `{"expiresAt":1}` | TTL 0s |

### `audit_logs`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId \| null |  |
| `action` | string | yes |
| `entityType` | string | yes |
| `entityId` | objectId \| null |  |
| `userName` | string | yes |
| `at` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `site_time` | `{"siteId":1,"at":-1}` |  |
| `site_action_time` | `{"siteId":1,"action":1,"at":-1}` |  |
| `entity_time` | `{"entityId":1,"at":-1}` |  |
| `user_time` | `{"userId":1,"at":-1}` |  |

### `counters`

| Field | Type | Required |
|---|---|---|
| `_id` | string | yes |
| `seq` | number ≥ 0 | yes |

| Index | Keys | Options |
|---|---|---|

### `migrations`

| Field | Type | Required |
|---|---|---|
| `_id` | string | yes |
| `appliedAt` | date | yes |
| `description` | string | yes |

| Index | Keys | Options |
|---|---|---|

### `print_jobs`

| Field | Type | Required |
|---|---|---|
| `_id` | objectId | yes |
| `siteId` | objectId | yes |
| `labelType` | LPN \| LOCATION \| SAMPLE \| FG \| RELEASED \| LOT | yes |
| `codes` | array of string | yes |
| `format` | HTML \| ZPL | yes |
| `reprint` | bool | yes |
| `userName` | string | yes |
| `at` | date | yes |

| Index | Keys | Options |
|---|---|---|
| `site_time` | `{"siteId":1,"at":-1}` |  |
| `codes` | `{"codes":1}` |  |

<!-- reference:end -->
