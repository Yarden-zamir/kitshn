/**
 * Whether the database has this table, as a condition in SQL (`budget/schema-probe`). A look in `sqlite_master` reads
 * every table, index and trigger, and the columns of one table read no row.
 */
export const there = (table: string): string => `EXISTS (SELECT 1 FROM pragma_table_info('${table}'))`;
