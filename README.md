# Graphwright

An AI-native, Neo4j-style graph database that runs entirely in the browser: a labelled property graph, a Cypher engine, and a 2D/3D view rendered with WebGPU (WebGL2 fallback). Every action in the UI is a JSON command on one command bus, so an AI can operate the database and the view exactly the way a person does. Zero dependencies, no build tools beyond Node.

![Graphwright showing part of the demo graph in 2D with a query result below](docs/screenshot.png)

The demo graph in 2D, filtered by a query, with a second query's rows below. [The same graph in 3D](docs/view-3d.png). Both pictures were taken with the WebGL2 renderer.

```
engine/engine.js   graph store, undo/redo, Cypher lexer/parser/executor, schema, algorithms, command bus (isomorphic: browser + Node)
app/render.js      mat4 math, orbit/ortho camera, WebGPU + WebGL2 renderers (same interface), layouts, layout worker, label overlay
app/app.js         UI, view/camera/select/layout/style commands, persistence, in-page agent, proxy bridge
app/index.html     shell + design tokens (light/dark)
build.js           inlines the three scripts into dist/index.html (one self-contained file)
proxy/server.js    zero-dep Node proxy: static host, LLM CORS proxy, HTTP API, live-tab bridge (SSE), MCP stdio server
tests/             engine, Cypher compatibility and proxy tests (node:test), app.smoke.js (headless DOM/WebGL shim runs the whole UI)
```

## Run it

**Windows:** double-click `start.bat`. It checks for Node.js (and opens the download page if it is missing), builds the app, starts the proxy and opens http://127.0.0.1:8787/ once the server is ready. Keep its window open while you work; close it or press Ctrl+C to stop, and the proxy saves first. Options pass straight through, for example `start.bat --port 8788` or `start.bat --token`. Running it again while Graphwright is up just opens the browser. To give the in-app agent a model, copy `.env.example` to `.env` and fill in an API key. If Windows asks whether to run a downloaded file, choose Run, or unblock the zip in its Properties before extracting.

**macOS and Linux:** `npm start` does the same: build, start, open the browser.


```bash
node build.js                       # -> dist/index.html
npm test                            # all tests, then a build and the headless UI smoke test

# serve locally (also enables the proxy bridge and the LLM proxy)
ANTHROPIC_API_KEY=sk-ant-... node proxy/server.js --port 8787
# then open http://localhost:8787
```

`dist/index.html` also works when opened directly from disk or hosted anywhere; the graph, queries and views all work that way. The agent panel needs a model: it uses the local proxy when the proxy served the page, or the host's model interface when the page runs as a claude.ai artifact. Opened from disk it has neither, and says so.

## Drive it from outside

Every command is a tool with a JSON schema. `GET /api/db/manifest?format=mcp|anthropic|openai` returns the manifest.

```bash
# Cypher over HTTP (Neo4j transactional-HTTP shape is accepted too)
curl -X POST localhost:8787/api/db/query -H 'content-type: application/json' \
  -d '{"statement":"MATCH (p:Person)-[:WORKS_AT]->(c) RETURN c.name, count(p) AS n ORDER BY n DESC"}'

# any command; view commands are forwarded to the open browser tab
curl -X POST localhost:8787/api/db/command -H 'content-type: application/json' \
  -d '{"name":"view_show","args":{"cypher":"MATCH (p:Person)-[r:KNOWS]->(q) RETURN p,r,q"}}'
```

MCP (stdio) for Claude Desktop, Cursor, etc.:

```json
{ "mcpServers": { "graphwright": { "command": "node", "args": ["/path/to/proxy/server.js", "--mcp", "--port", "8787"] } } }
```

When a browser tab is connected, the tab is the live database and every command (data and view) runs there; `view_snapshot` comes back as an image. Without a tab, data commands run on a headless engine persisted to `--data/graph.json`.

If Graphwright is already running (for example from `start.bat`), an MCP client that launches `server.js --mcp` on the same port forwards its commands to the running app, so the agent works on the graph that is open in your browser, and the app's write policy still applies. If that app is closed later, the MCP server takes over the port and carries on with the saved graph.

## Cypher coverage

MATCH, OPTIONAL MATCH, WHERE, WITH, RETURN, UNWIND, CREATE, MERGE (ON CREATE / ON MATCH), SET (property, `+=`, `=`, labels), REMOVE, DELETE, DETACH DELETE, FOREACH, UNION / UNION ALL, CALL … YIELD … WHERE, `CALL { … }` subqueries, `EXISTS { … }` and `COUNT { … }`; patterns with directions, multiple labels/types, property maps, variable-length `*m..n`, `shortestPath` / `allShortestPaths`; DISTINCT, ORDER BY, SKIP, LIMIT; aggregations (count, sum, avg, min, max, collect, stdev, percentileDisc/Cont, DISTINCT); CASE, list and pattern comprehensions, `reduce`, `all/any/none/single`, pattern predicates, `IN`, `STARTS/ENDS WITH`, `CONTAINS`, `=~`, `IS NULL`, `n:Label`; 3-valued logic; parameters; ~75 functions incl. `date/datetime`, `randomUUID`, `toIntegerOrNull`; procedures `db.labels/relationshipTypes/propertyKeys/schema`, `algo.pagerank/degree/components/betweenness`; `EXPLAIN`.

Schema: `CREATE INDEX [name] FOR (n:Label) ON (n.prop)`, `CREATE CONSTRAINT [name] FOR (n:Label) REQUIRE n.prop IS UNIQUE`, `CREATE FULLTEXT INDEX` and `CREATE VECTOR INDEX` (see Search and vectors), `DROP INDEX/CONSTRAINT name [IF EXISTS]`, `SHOW [FULLTEXT|VECTOR|RANGE] INDEXES`, `SHOW CONSTRAINTS`. `EXPLAIN` and `PROFILE` prefixes. Equality lookups on indexed properties (`{name: $x}` or `WHERE n.name = $x`) become index seeks, and uniqueness is enforced on every write; MERGE on 8k indexed nodes and relationships takes ~300 ms instead of ~30 s.

Deliberate difference from Neo4j: `/` is always floating-point (JS has one number type); use `toInteger(a/b)` to truncate.

Variable-length patterns follow Neo4j: `[:R*]` has no hop cap (a 2,500-hop depth guard and the query time limit stop runaway expansions, with a hint to add an upper bound), and `shortestPath` searches any distance. `size((a)-->())` counts matches as in Neo4j 4 (`COUNT { (a)-->() }` is the Neo4j 5 form). Strings accept `\uXXXX`, `\b` and `\f` escapes, backticked names can contain doubled backticks, `true` / `false` / `null` / `CASE` / `NOT` work as map values, and properties set to null are not stored. Schema changes (indexes, constraints, full-text and vector indexes) take part in undo, redo and transaction rollback.

Also supported: map projections (`p {.name, .*, key: expr, someVar}`), `COLLECT { ... }` subqueries, label expressions in patterns and in WHERE (`:A|B`, `:A&B`, `:!A`, `:%`, with parentheses) and relationship type checks (`WHERE r:KNOWS`), Java-style inline regex flags at the start of a pattern (`(?i)`, `(?s)`, `(?m)`, `(?x)`), parameter maps in patterns (`CREATE (n:Person $props)`), `shortestPath` with its endpoints matched inline, hex and octal literals, keywords as variable names where they are followed by `:`, `)` or `.` (`(end:Stop)`, `end.name`; a bare `end` still needs backticks), `db.schema.visualization()`, `SHOW PROCEDURES` and `SHOW FUNCTIONS`, and `YIELD ... WHERE ...` after any SHOW command. `LOAD CSV` explains how to import instead.

Temporal values are ISO-8601 strings, the form Neo4j's HTTP API returns. `date()`, `datetime()`, `localdatetime()`, `time()`, `localtime()` and `duration()` build them (from strings, maps or `{epochSeconds}` / `{epochMillis}`); `d.year`, `d.dayOfWeek`, `d.week`, `d.epochSeconds`, `dur.hours`, `dur.minutesOfHour` and the other Neo4j components read them; `+` and `-` with a duration do calendar arithmetic (month ends clamp, so 2024-01-31 plus one month is 2024-02-29); durations scale with `*` and `/`; `duration.between`, `duration.inMonths`, `duration.inDays`, `duration.inSeconds`, `date.truncate` and `datetime.truncate` behave as in Neo4j. Datetimes keep their UTC offset and compare and sort by instant. Named time zones such as `Europe/Berlin` are refused (use an offset), and precision stops at milliseconds.

## Agent write policy

The agent panel has three modes: *can edit* (default), *asks first* (every mutating command, including write queries, opens a confirmation), and *read-only* (writes are refused with a hint the agent can relay). The same policy applies to MCP clients when a tab is connected. `query_run` counts as a write only when the statement contains write clauses.

## Import

Data tab: JSON export, Cypher script, or CSV (`io_import_csv`: rows as nodes with an optional id column for upserts, or rows as relationships resolved by `Label.property=column` on both ends).

JSON import validates as it goes and reports what it skipped: relationships whose endpoints are missing, repeated node or relationship ids (the first one wins), and property values that cannot be stored (maps, mixed-type lists, the key `__proto__`). Non-numeric ids such as `"n1"` are remapped.

The Cypher export (`io_export` with format `cypher`, or Export Cypher in the Data tab) is a script that runs in Neo4j 5 and in Graphwright. It creates nodes and relationships in batched `UNWIND` statements keyed on a temporary unique property, so re-importing is index-backed instead of O(nodes x relationships) (3,000 nodes and 9,000 relationships re-import in about a second), then removes the temporary key and recreates your indexes, constraints, full-text and vector indexes.

## Scale

- Persistence is IndexedDB (localStorage only as a fallback), so graphs well beyond 5 MB survive reloads.
- The force layout runs in a Web Worker built from the same `ForceLayout` source (Barnes-Hut octree); if workers are unavailable it falls back to time-sliced main-thread ticks automatically. Drag, pin and instant layouts stay authoritative on the main thread.
- Data tab: *Generate graph* builds a synthetic preferential-attachment graph (up to 100k nodes) to try the renderer and layout at size; `io_generate` does the same for agents.

## Analytics

`algo_communities` (Louvain modularity, `writeProperty` stores the id), `algo_shortest_path` / `CALL algo.dijkstra(a, b, 'weight')` (weighted), PageRank, degree, betweenness, components. `style_color_by` colours nodes by any property (categorical palette, or a cool-to-warm gradient for numeric values) so "find communities and colour by them" is two tool calls. `graph_history` lists recent write transactions for undo decisions.

## Search and vectors

- `CREATE FULLTEXT INDEX entityNames FOR (n:Person|Company) ON EACH [n.name, n.bio]`, then `CALL db.index.fulltext.queryNodes('entityNames', 'amra~ +berlin', {limit: 10}) YIELD node, score`. The query language is a Lucene subset: words (any may match), `+required`, `-excluded`, `prefix*`, `fuzzy~` or `fuzzy~1`, `"all these words"` (matched as a set, not by position), `AND` / `OR` / `NOT`. Scoring is BM25; matching ignores case and accents; there is no stemming. The index is rebuilt lazily after writes.
- The `search_fulltext` command (agent tool, MCP tool and the search box in the header) searches every full-text index plus the name and title of every node, so it works before you create any index.
- `CREATE VECTOR INDEX docEmb FOR (d:Doc) ON (d.embedding) OPTIONS {indexConfig: {`vector.dimensions`: 1536, `vector.similarity_function`: 'cosine'}}`, then `CALL db.index.vector.queryNodes('docEmb', 5, $vector) YIELD node, score`. Search is exact (brute force over the label), and the vectors are list properties you supply; Graphwright does not compute embeddings. `vector.similarity.cosine` and `vector.similarity.euclidean` follow Neo4j's normalisation to 0..1.
- Common APOC functions that generated Cypher tends to use: `apoc.text.join / levenshteinDistance / capitalize / clean`, `apoc.coll.sum / avg / min / max / toSet / flatten / sort`, `apoc.map.merge`, `apoc.convert.toJson`.

## Guardrails and PROFILE

- Every query runs under a time limit (10 s in the browser, 30 s in the proxy via `--query-timeout`, or `timeoutMs` on `query_run`) and a cap of 1,000,000 intermediate rows. A stopped query writes nothing and returns `code: "timeout"` or `code: "too_many_rows"` with a hint, so an agent can narrow it instead of freezing the tab. `range()` refuses to build more than 10 million elements.
- The linter (`query_validate`, and warnings on every run) flags cartesian products: unconnected patterns in one MATCH whose estimated product exceeds 10,000 rows, taking variables bound by earlier clauses into account.
- `PROFILE <query>` or the Profile button returns rows out and milliseconds for each clause.
- On large graphs `algo.betweenness` samples source nodes and says so in a warning (20k nodes: about 1.3 s); Dijkstra uses a binary heap (20k nodes: about 40 ms).

## Checkpoints and text extraction

- `db_checkpoint_save / list / restore / delete` keep named snapshots of the whole graph and its index definitions: in IndexedDB in the browser, under `data/checkpoints` in the proxy. Restore saves the current graph first as `before restore <time>`. The agent is told to checkpoint before large or destructive changes; saving is allowed in read-only mode, while restore and delete count as writes. The Data tab has the same controls.
- **Extract graph from text with the agent** (Data tab, when an agent is available): paste text and the agent saves a checkpoint, MERGEs the entities and relationships in one script (reusing your existing labels and nodes), then shows what it added.

## Security

The proxy listens on 127.0.0.1 and holds two things worth protecting: your graph, and (if you set one) an API key it spends through `/api/llm`. A local server that answers any caller would let any web page open in the same browser use both, so the proxy checks who is asking:

- The Host header must be `localhost`, `127.0.0.1` or `[::1]`, which blocks DNS rebinding. Add names with `--allow-host`.
- `/api/*` refuses requests from another origin (an `Origin` header that isn't the proxy's own, or `Sec-Fetch-Site: cross-site`) and POST bodies that are not `application/json`, which blocks form and text/plain CSRF. Allow a page served elsewhere with `--allow-origin http://localhost:5173`.
- `--token <secret>` (a bare `--token` generates one; or set `GRAPHWRIGHT_TOKEN`) requires a token. API clients send `Authorization: Bearer <secret>`. The browser opens `/?token=<secret>` once and receives an HttpOnly, SameSite=Strict cookie, and the app then removes the token from the address bar. For access from other machines, combine it with `--host 0.0.0.0 --allow-host <your-hostname>`; without a token the proxy prints a warning.
- MCP over stdio is unaffected: it is a local process you started yourself.
- The page only talks to a proxy when a proxy served it (the proxy adds a `graphwright-proxy` meta tag), so hosted copies never probe `/api`.

- Static files are served only from inside the web root (a sibling directory whose name merely starts with the root's name, such as `dist-secret` next to `dist`, is outside it). Malformed URLs get a 400.
- The proxy writes `graph.json` and checkpoints atomically (temp file, fsync, rename). If `graph.json` cannot be read at startup it is renamed to `graph.json.corrupt-<time>` instead of being overwritten by the next save.

## Tests

`npm test` (nothing to install) runs the engine tests, the Cypher compatibility suite, the proxy tests and a headless smoke test of the whole app. The compatibility suite checks over a hundred queries against the results Neo4j 5 gives. New gaps can be recorded as TODO tests (node:test's `todo` option), which are reported without failing the build; none are open right now. The proxy tests start real proxy processes and check the security gate, static-file containment and disk safety.

## Not in this version

Worker offload of the query engine itself (only the layout is off-thread, so the query time limit bounds a pause rather than preventing one), relationship and composite indexes, approximate (HNSW) vector search and computing embeddings, stemming and positional phrase matching in full-text search, a write-ahead log (persistence is a JSON snapshot in IndexedDB / on disk), the Bolt protocol, existence constraints, spatial types (point() returns its map unchanged), named time zones, clustering. The renderer draws sphere impostors, 1px lines and screen-space arrowheads; it has been exercised headlessly, not yet profiled on real GPUs.

## License

MIT. See [LICENSE](LICENSE).
