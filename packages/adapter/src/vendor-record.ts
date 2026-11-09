/**
 * One record of a vendor's transcript or SDK stream, as `JSON.parse` produced it: an object whose
 * fields are whatever that vendor build wrote. The normalizers walk it field by field and check the
 * type of every value before it reaches an event, which is the narrowing `unknown` would demand,
 * done once per read rather than once per access path - so this stays the one place `any` is named.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped vendor JSON, read defensively field by field (see above)
export type VendorRecord = Record<string, any>;
