/**
 * Provider-neutral errors the operations layer raises on purpose.
 *
 * `UnsupportedQueryError` means "this read cannot honour the query you sent":
 * a search on a grid with no searchable columns, a status filter it cannot
 * parse, a company type it does not know. It is a CALLER BUG, not an outage —
 * the alternative to throwing was returning unfiltered rows that read as
 * matches. Callers that degrade a section on an ordinary fetch failure must
 * NOT degrade on this one: `project_status_brief` did, and reported "Change
 * orders unavailable" for every project without anything ever saying why.
 */
export class UnsupportedQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedQueryError";
  }
}
