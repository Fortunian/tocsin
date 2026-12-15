// TCS-124: the seeded migration and source lists, one small file per entry, so
// parallel PRs add a file and never edit a shared list.
//   tests/worker/migrations.d/<name>.sql  one empty file per file in migrations/
//   tests/worker/sources.d/<id>.json      { "config_json": "<exact seeded text>" }
// A new migration adds its empty file; a new source adds its json file.

const migrationFiles = import.meta.glob("./migrations.d/*.sql", { eager: true, query: "?raw", import: "default" });
const sourceFiles = import.meta.glob<{ config_json: string }>("./sources.d/*.json", { eager: true, import: "default" });

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const base = (path: string, ext: string): string => fileName(path).slice(0, -ext.length);

/** The expected migration file names, sorted ("0001_init.sql", ...). */
export const MIGRATIONS: string[] = Object.keys(migrationFiles).map(fileName).sort();

/** The expected seeded source ids, sorted. */
export const SOURCES: string[] = Object.keys(sourceFiles)
  .map((p) => base(p, ".json"))
  .sort();

/** The exact seeded config_json of each source. */
export const SEEDED_CONFIG: Record<string, string> = Object.fromEntries(
  Object.entries(sourceFiles).map(([p, v]) => [base(p, ".json"), v.config_json]),
);
