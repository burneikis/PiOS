import { Type } from "typebox";

/** A plain string enum: half the tokens of a union, and every provider takes it. */
export const oneOf = <T extends string>(...values: T[]) => Type.Unsafe<T>({ type: "string", enum: values });
