// A deterministic defect in a proposed task. Runtime, I/O and authorization
// failures must propagate without being converted into author feedback.
export class FileValidationError extends Error {}
