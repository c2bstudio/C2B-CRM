import { v7 } from 'uuid';

/** Time-ordered UUID v7: keeps primary-key indexes compact and inserts fast. */
export const newId = (): string => v7();
