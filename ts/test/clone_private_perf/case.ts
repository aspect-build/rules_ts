export const values: ReadonlyArray<number> = [1, 2, 3];
export const total: number = values.reduce((sum, value) => sum + value, 0);
