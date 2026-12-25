import postgres from "postgres";

export type Sql = postgres.Sql;

/** What both the connection pool and a transaction can do: run queries. */
export type Db = Sql | postgres.TransactionSql;

export function createDb(url: string): Sql {
  return postgres(url, {
    max: 10,
    idle_timeout: 30,
    onnotice: () => {},
    transform: { undefined: null },
  });
}
