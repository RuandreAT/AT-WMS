"use client";

import type { ComponentProps } from "react";

/**
 * A filter dropdown inside a GET search form that applies as soon as a value is picked, so the
 * list never shows results that don't match what the dropdown says. The form's own button still
 * applies the text search.
 */
export function FilterSelect(props: Omit<ComponentProps<"select">, "onChange">) {
  return <select {...props} onChange={(e) => e.currentTarget.form?.requestSubmit()} />;
}
