import { type ZodError } from "zod";

export function formatValidationError(error: ZodError): string {
  return error.issues
    .map(issue => {
      const path = issue.path.length === 0 ? "<root>" : issue.path.join(".");
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}
