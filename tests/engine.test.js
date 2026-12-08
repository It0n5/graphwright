const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine/engine.js');

function fresh() { const eng = E.createEngine(); return eng; }
function seeded() {
  const eng = fresh();
  eng.script(`
    CREATE (a:Person {name:'Alice', age:34, tags:['x','y']})
    CREATE (b:Person {name:'Bob', age:29})
    CREATE (c:Person:Admin {name:'Carol', age:41})
    CREATE (d:Company {name:'Acme', founded:1999})
    CREATE (a)-[:KNOWS {since:2010}]->(b)
    CREATE (b)-[:KNOWS {since:2015}]->(c)
    CREATE (a)-[:WORKS_AT]->(d)
    CREATE (c)-[:WORKS_AT]->(d)
  `);
  return eng;
}

test('lexer: keywords, strings, numbers, params, punctuation', () => {
  const t = E.tokenize("MATCH (n:Person {name: 'O\\'Neil'}) WHERE n.age >= 30 AND n.end <> $p RETURN n LIMIT 1.5e2");
  assert.equal(t[0].type, 'kw'); assert.equal(t[0].value, 'MATCH');
  assert.ok(t.some(x => x.type === 'str' && x.value === "O'Neil"));
  assert.ok(t.some(x => x.type === 'punct' && x.value === '>='));
  assert.ok(t.some(x => x.type === 'ident' && x.value === 'end'), 'keyword after dot is an identifier');
  assert.ok(t.some(x => x.type === 'param' && x.value === 'p'));
  assert.ok(t.some(x => x.type === 'num' && x.value === 150));
});

test('parser: patterns, directions, variable length, where, return', () => {
  const ast = E.parse('MATCH p = (a:Person {name:$n})-[r:KNOWS|LIKES*1..3]->(b)<-[:WORKS_AT]-(c) WHERE a.age > 10 RETURN DISTINCT a.name AS name, count(*) ORDER BY name DESC SKIP 1 LIMIT 5');
  const m = ast.clauses[0];
  assert.equal(m.type, 'MATCH');
  const path = m.patterns[0];
  assert.equal(path.variable, 'p');
  assert.deepEqual(path.elements[1].types, ['KNOWS', 'LIKES']);
  assert.equal(path.elements[1].direction, 'out');
  assert.equal(path.elements[1].minHops, 1); assert.equal(path.elements[1].maxHops, 3);
  assert.equal(path.elements[3].direction, 'in');
  const r = ast.clauses[1];
  assert.equal(r.type, 'RETURN'); assert.equal(r.distinct, true); assert.equal(r.items[0].alias, 'name'); assert.equal(r.items[1].alias, 'count(*)');
  assert.equal(r.orderBy[0].desc, true);
});

test('parser: structured errors', () => {
  assert.throws(() => E.parse('MATCH (n RETURN n'), e => e.name === 'CypherError' && typeof e.pos === 'number' && e.expected.includes(')'));
  assert.throws(() => E.parse('RETRUN 1'), e => /clause/i.test(e.message));
});

test('create + match + return', () => {
  const eng = seeded();
  const r = eng.run('MATCH (p:Person) RETURN p.name AS name ORDER BY name');
  assert.deepEqual(r.columns, ['name']);
  assert.deepEqual(r.rows.map(x => x[0]), ['Alice', 'Bob', 'Carol']);
  const r2 = eng.run("MATCH (a:Person)-[k:KNOWS]->(b) RETURN a.name, b.name, k.since ORDER BY k.since");
  assert.deepEqual(r2.rows, [['Alice', 'Bob', 2010], ['Bob', 'Carol', 2015]]);
});

test('where filters, comparisons, null semantics, string ops, IN, labels', () => {
  const eng = seeded();
  assert.equal(eng.run('MATCH (p:Person) WHERE p.age > 30 RETURN count(*)').rows[0][0], 2);
  assert.equal(eng.run("MATCH (p:Person) WHERE p.name STARTS WITH 'A' RETURN p.name").rows[0][0], 'Alice');
  assert.equal(eng.run("MATCH (p:Person) WHERE p.name CONTAINS 'o' RETURN count(p)").rows[0][0], 2);
  assert.equal(eng.run("MATCH (p) WHERE p.missing > 1 RETURN count(*)").rows[0][0], 0, 'null comparison is not true');
  assert.equal(eng.run("MATCH (p) WHERE p.missing IS NULL RETURN count(*)").rows[0][0], 4);
  assert.equal(eng.run("MATCH (p:Person) WHERE p.name IN ['Bob','Carol'] RETURN count(*)").rows[0][0], 2);
  assert.equal(eng.run("MATCH (p:Person) WHERE p:Admin RETURN p.name").rows[0][0], 'Carol');
  assert.equal(eng.run("MATCH (p:Person) WHERE NOT p:Admin RETURN count(*)").rows[0][0], 2);
  assert.equal(eng.run("MATCH (p:Person) WHERE 'x' IN p.tags RETURN p.name").rows[0][0], 'Alice');
  assert.equal(eng.run("MATCH (p:Person) WHERE p.name =~ 'A.*' RETURN p.name").rows[0][0], 'Alice');
});

test('undirected and incoming patterns, relationship uniqueness', () => {
  const eng = seeded();
  assert.equal(eng.run('MATCH (b:Person {name:"Bob"})--(x) RETURN count(x)').rows[0][0], 2);
  assert.equal(eng.run('MATCH (b:Person {name:"Bob"})<--(x) RETURN x.name').rows[0][0], 'Alice');
  // (a)-[]-(b)-[]-(c): the same relationship cannot be used twice in one pattern
  assert.equal(eng.run('MATCH (a:Person {name:"Bob"})-[r1]-(b)-[r2]-(c) RETURN count(*)').rows[0][0], 2);
});

test('variable length paths and path values', () => {
  const eng = seeded();
  const r = eng.run("MATCH (a:Person {name:'Alice'})-[:KNOWS*1..2]->(x) RETURN x.name ORDER BY x.name");
  assert.deepEqual(r.rows.map(x => x[0]), ['Bob', 'Carol']);
  const p = eng.run("MATCH p = (a:Person {name:'Alice'})-[:KNOWS*2]->(x) RETURN length(p), [n IN nodes(p) | n.name] AS names");
  assert.deepEqual(p.rows[0], [2, ['Alice', 'Bob', 'Carol']]);
  const z = eng.run("MATCH (a:Person {name:'Alice'})-[:KNOWS*0..1]->(x) RETURN count(x)");
  assert.equal(z.rows[0][0], 2, 'zero-length path includes start node');
});

test('shortestPath', () => {
  const eng = seeded();
  const r = eng.run("MATCH (a:Person {name:'Alice'}), (c:Person {name:'Carol'}) MATCH p = shortestPath((a)-[*..5]-(c)) RETURN length(p), [n IN nodes(p) | n.name] AS names");
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0][0], 2);
  assert.deepEqual(r.rows[0][1], ['Alice', 'Bob', 'Carol']);
});

test('optional match yields nulls', () => {
  const eng = seeded();
  const r = eng.run('MATCH (p:Person) OPTIONAL MATCH (p)-[:WORKS_AT]->(c) RETURN p.name, c.name ORDER BY p.name');
  assert.deepEqual(r.rows, [['Alice', 'Acme'], ['Bob', null], ['Carol', 'Acme']]);
});

test('aggregation, grouping, collect, distinct, with', () => {
  const eng = seeded();
  const r = eng.run('MATCH (c:Company)<-[:WORKS_AT]-(p) RETURN c.name AS company, count(p) AS n, collect(p.name) AS people, avg(p.age) AS avgAge');
  assert.equal(r.rows[0][0], 'Acme'); assert.equal(r.rows[0][1], 2); assert.deepEqual(r.rows[0][2].sort(), ['Alice', 'Carol']); assert.equal(r.rows[0][3], 37.5);
  const w = eng.run('MATCH (p:Person) WITH p ORDER BY p.age DESC LIMIT 2 RETURN collect(p.name) AS top');
  assert.deepEqual(w.rows[0][0], ['Carol', 'Alice']);
  const d = eng.run('MATCH (p:Person)-[]->(x) RETURN DISTINCT labels(x) AS l ORDER BY l');
  assert.equal(d.rows.length, 3);
  const g = eng.run('MATCH (p:Person) RETURN p.age > 30 AS senior, count(*) AS n ORDER BY senior');
  assert.deepEqual(g.rows, [[false, 1], [true, 2]]);
  assert.equal(eng.run('MATCH (p:Nope) RETURN count(*)').rows[0][0], 0, 'count over empty is 0');
  const ob = eng.run('MATCH (p:Person)-[:KNOWS]->(q) RETURN p.name, count(q) ORDER BY count(q) DESC');
  assert.equal(ob.rows.length, 2);
});

test('unwind, list functions, case, arithmetic, integer division', () => {
  const eng = fresh();
  assert.deepEqual(eng.run('UNWIND [1,2,3] AS x RETURN x*2 AS y').rows.map(r => r[0]), [2, 4, 6]);
  assert.deepEqual(eng.run('RETURN 7/2, toInteger(7/2), 7 % 3, 2^3, -3').rows[0], [3.5, 3, 1, 8, -3]);
  assert.deepEqual(eng.run("RETURN head([1,2]), last([1,2]), size([1,2,3]), range(1,5,2), reverse('abc'), toUpper('a'), substring('hello',1,3), split('a,b',','), coalesce(null, 2)").rows[0], [1, 2, 3, [1, 3, 5], 'cba', 'A', 'ell', ['a', 'b'], 2]);
  assert.deepEqual(eng.run("UNWIND [1,5,9] AS n RETURN CASE WHEN n < 3 THEN 'low' WHEN n < 7 THEN 'mid' ELSE 'high' END AS c").rows.map(r => r[0]), ['low', 'mid', 'high']);
  assert.deepEqual(eng.run("UNWIND ['a','b'] AS n RETURN CASE n WHEN 'a' THEN 1 ELSE 2 END").rows.map(r => r[0]), [1, 2]);
  assert.deepEqual(eng.run('RETURN [x IN range(1,6) WHERE x % 2 = 0 | x * 10] AS l').rows[0][0], [20, 40, 60]);
  assert.equal(eng.run('RETURN all(x IN [2,4] WHERE x % 2 = 0)').rows[0][0], true);
  assert.deepEqual(eng.run('RETURN {a:1, b:[1,2]}.b[1], [1,2,3][1..], "abc" + 1').rows[0], [2, [2, 3], 'abc1']);
  assert.equal(eng.run('RETURN 1 = "a"').rows[0][0], false);
  assert.equal(eng.run('RETURN null = null').rows[0][0], null);
  assert.equal(eng.run('RETURN true AND null').rows[0][0], null);
  assert.equal(eng.run('RETURN false AND null').rows[0][0], false);
});

test('parameters', () => {
  const eng = seeded();
  assert.equal(eng.run('MATCH (p:Person {name:$name}) RETURN p.age', { name: 'Bob' }).rows[0][0], 29);
  assert.throws(() => eng.run('RETURN $missing'), /parameter/);
});

test('merge, set, remove, delete and stats', () => {
  const eng = seeded();
  let r = eng.run("MERGE (p:Person {name:'Alice'}) ON MATCH SET p.seen = true ON CREATE SET p.new = true RETURN p.seen, p.new");
  assert.deepEqual(r.rows[0], [true, null]); assert.equal(r.stats.nodesCreated, 0);
  r = eng.run("MERGE (p:Person {name:'Dan'}) ON CREATE SET p.new = true RETURN p.new");
  assert.deepEqual(r.rows[0], [true]); assert.equal(r.stats.nodesCreated, 1);
  r = eng.run("MATCH (a:Person {name:'Alice'}), (d:Person {name:'Dan'}) MERGE (a)-[k:KNOWS]->(d) RETURN k");
  assert.equal(r.stats.relationshipsCreated, 1);
  r = eng.run("MATCH (a:Person {name:'Alice'}), (d:Person {name:'Dan'}) MERGE (a)-[k:KNOWS]->(d) RETURN k");
  assert.equal(r.stats.relationshipsCreated, 0, 'merge is idempotent');
  r = eng.run("MATCH (p:Person {name:'Bob'}) SET p.age = p.age + 1, p:Senior, p += {city:'Kyoto'} RETURN p.age, labels(p), p.city");
  assert.equal(r.rows[0][0], 30); assert.ok(r.rows[0][1].includes('Senior')); assert.equal(r.rows[0][2], 'Kyoto');
  r = eng.run("MATCH (p:Person {name:'Bob'}) REMOVE p.city, p:Senior RETURN p.city, labels(p)");
  assert.deepEqual(r.rows[0], [null, ['Person']]);
  assert.throws(() => eng.run("MATCH (p:Person {name:'Bob'}) DELETE p"), /DETACH/);
  r = eng.run("MATCH (p:Person {name:'Bob'}) DETACH DELETE p");
  assert.equal(r.stats.nodesDeleted, 1); assert.equal(r.stats.relationshipsDeleted, 2);
  assert.equal(eng.run('MATCH (p:Person) RETURN count(*)').rows[0][0], 3);
  assert.throws(() => eng.run("MATCH (p:Person {name:'Alice'}) SET p.bad = {a:1}"), /primitive/);
});

test('transactions roll back on error and undo/redo restore state', () => {
  const eng = seeded();
  const before = eng.store.nodes.size;
  assert.throws(() => eng.run("CREATE (x:Tmp) WITH x MATCH (p:Person) DELETE p"));
  assert.equal(eng.store.nodes.size, before, 'failed query left no trace');
  eng.run("CREATE (x:Tmp {name:'t'})");
  assert.equal(eng.store.nodes.size, before + 1);
  eng.store.undo();
  assert.equal(eng.store.nodes.size, before);
  eng.store.redo();
  assert.equal(eng.store.nodes.size, before + 1);
  eng.run("MATCH (p:Person {name:'Alice'}) DETACH DELETE p");
  assert.equal(eng.store.rels.size, 2);
  eng.store.undo();
  assert.equal(eng.store.rels.size, 4, 'undo restores relationships too');
  assert.equal(eng.run("MATCH (p:Person {name:'Alice'})-->(x) RETURN count(x)").rows[0][0], 2);
});

test('script runs several statements atomically', () => {
  const eng = fresh();
  const res = eng.script("CREATE (:A {n:1}); CREATE (:B {n:2}); MATCH (a:A),(b:B) CREATE (a)-[:R]->(b);");
  assert.equal(res.length, 3);
  assert.equal(eng.store.rels.size, 1);
  assert.throws(() => eng.script("CREATE (:C); RETURN 1/0;"), /Division/);
  assert.equal(eng.store.labelIndex.get('C') ? eng.store.labelIndex.get('C').size : 0, 0, 'atomic rollback');
});

test('procedures and algorithms', () => {
  const eng = seeded();
  const l = eng.run('CALL db.labels() YIELD label, count RETURN label, count ORDER BY label');
  assert.deepEqual(l.rows[0], ['Admin', 1]);
  const pr = eng.run('CALL algo.pagerank() YIELD node, score RETURN node.name, score LIMIT 1');
  assert.equal(pr.rows[0][0], 'Acme');
  const dg = eng.run('CALL algo.degree() YIELD node, degree WHERE degree > 1 RETURN count(*)');
  assert.equal(dg.rows[0][0], 4);
  assert.equal(eng.run('CALL algo.components() YIELD component RETURN count(DISTINCT component)').rows[0][0], 1);
  assert.throws(() => eng.run('CALL algo.pagerunk()'), e => /algo.pagerank/.test(e.hint));
});

test('explain, lint warnings, structured runtime errors', () => {
  const eng = seeded();
  const ex = eng.run('EXPLAIN MATCH (p:Person)-[:KNOWS]->(q) WHERE p.age > 1 RETURN q.name ORDER BY q.name LIMIT 3');
  assert.ok(ex.plan[0].startsWith('NodeByLabelScan'));
  assert.ok(ex.plan.some(s => s.startsWith('Expand')));
  const w = eng.run('MATCH (p:Persn)-[:KNOWZ]->(q) WHERE q.nam = 1 RETURN q');
  assert.ok(w.warnings.some(x => x.includes(':Person')));
  assert.ok(w.warnings.some(x => x.includes(':KNOWS')));
  assert.ok(w.warnings.some(x => x.includes("'name'")));
  try { eng.run('MATCH (p:Person) RETURN q.name'); assert.fail(); } catch (e) { assert.ok(/not defined/.test(e.message)); assert.ok(/p/.test(e.hint)); }
  try { eng.run('RETURN toUppr("a")'); assert.fail(); } catch (e) { assert.ok(/toupper/i.test(e.hint)); }
});

test('schema describe and export/import round trip', () => {
  const eng = seeded();
  const s = eng.schema();
  assert.equal(s.labels.Person.count, 3);
  assert.equal(s.labels.Person.properties.name.type, 'string');
  assert.ok(Object.keys(s.relationshipTypes.KNOWS.patterns)[0].includes('(:Person)-[:KNOWS]->(:Person'));
  assert.ok(eng.schemaText().includes('(:Person) x3'));
  const json = eng.store.toJSON();
  const e2 = fresh(); e2.store.load(json);
  assert.equal(e2.run('MATCH (a)-[r]->(b) RETURN count(r)').rows[0][0], 4);
  const e3 = fresh(); e3.script(E.exportCypher(eng.store));
  assert.equal(e3.run('MATCH (a:Person)-[:KNOWS]->(b) RETURN count(*)').rows[0][0], 2);
  assert.equal(e3.run('MATCH (n) WHERE n._id IS NOT NULL RETURN count(*)').rows[0][0], 0);
});

test('command bus: manifest, dispatch, errors, log', async () => {
  const eng = seeded();
  const bus = eng.bus;
  const m = bus.manifest('mcp');
  assert.ok(m.find(t => t.name === 'query_run' && t.inputSchema.required.includes('cypher')));
  assert.ok(bus.manifest('anthropic')[0].input_schema);
  let r = await bus.dispatch('query.run', { cypher: 'MATCH (p:Person) RETURN p.name ORDER BY p.name LIMIT 1' });
  assert.equal(r.ok, true); assert.deepEqual(r.result.rows, [['Alice']]);
  r = await bus.dispatch('query_run', { cypher: 'MATCH (p:Person RETURN p' });
  assert.equal(r.ok, false); assert.equal(typeof r.pos, 'number');
  r = await bus.dispatch('graph_neighbors', { id: 0, depth: 2 });
  assert.equal(r.result.nodes.length, 4);
  r = await bus.dispatch('nope', {});
  assert.equal(r.ok, false);
  assert.equal(bus.log.length, 4);
  r = await bus.dispatch('graph_create_node', { labels: ['Person'], props: { name: 'Eve' } });
  assert.equal(r.result.id >= 0, true);
  r = await bus.dispatch('graph_undo', {});
  assert.equal(r.result.undone, 'create node');
  r = await bus.dispatch('schema_describe', { format: 'text' });
  assert.ok(r.result.text.includes('Person'));
});

test('demo graph loads and is queryable', () => {
  const eng = fresh();
  const info = eng.loadDemo();
  assert.ok(info.nodes > 50 && info.rels > 100);
  const r = eng.run('MATCH (p:Person)-[:WORKS_AT]->(c:Company)-[:LOCATED_IN]->(city) RETURN city.name, count(p) AS n ORDER BY n DESC LIMIT 1');
  assert.equal(r.rows.length, 1);
  const s = eng.run('MATCH (a:Person {name:"Amara Okafor"}), (b:Project {name:"Aurora"}) MATCH p = shortestPath((a)-[*..6]-(b)) RETURN length(p)');
  assert.ok(s.rows.length === 1);
});

test('indexes and uniqueness constraints: lookup, seek, violations, undo/redo consistency', () => {
  const eng = seeded();
  let r = eng.run('CREATE INDEX person_name FOR (p:Person) ON (p.name)');
  assert.equal(r.stats.indexesAdded, 1);
  r = eng.run('CREATE CONSTRAINT company_name IF NOT EXISTS FOR (c:Company) REQUIRE c.name IS UNIQUE');
  assert.equal(eng.store.listIndexes().length, 2);
  r = eng.run('SHOW INDEXES');
  assert.equal(r.rows.length, 2); assert.equal(r.columns[0], 'name');
  r = eng.run('SHOW CONSTRAINTS');
  assert.equal(r.rows.length, 1); assert.equal(r.rows[0][0], 'company_name');
  // seek is used for property maps and WHERE equality
  let plan = eng.explain("MATCH (p:Person {name:'Bob'}) RETURN p");
  assert.ok(plan[0].startsWith('NodeIndexSeek'), plan[0]);
  plan = eng.explain("MATCH (p:Person) WHERE p.name = $n AND p.age > 1 RETURN p");
  assert.ok(plan[0].startsWith('NodeIndexSeek'), plan[0]);
  plan = eng.explain("MATCH (p:Person) WHERE p.name = p.name RETURN p");
  assert.ok(plan[0].startsWith('NodeByLabelScan'), 'self-referencing equality does not seek');
  assert.equal(eng.run("MATCH (p:Person) WHERE p.name = 'Bob' RETURN p.age").rows[0][0], 29);
  assert.equal(eng.run("MATCH (p:Person {name:'Nobody'}) RETURN count(*)").rows[0][0], 0);
  // constraint enforcement on create, set and label add; transaction rolls back
  assert.throws(() => eng.run("CREATE (:Company {name:'Acme'})"), /uniqueness constraint/);
  assert.equal(eng.store.nodes.size, 4);
  eng.run("CREATE (:Company {name:'Globex'})");
  assert.throws(() => eng.run("MATCH (c:Company {name:'Globex'}) SET c.name = 'Acme'"), /uniqueness/);
  assert.equal(eng.run("MATCH (c:Company {name:'Globex'}) RETURN c.name").rows[0][0], 'Globex');
  assert.throws(() => eng.run("MATCH (p:Person {name:'Alice'}) SET p.name = 'Acme', p:Company"), /uniqueness/);
  // index follows updates, deletes, undo and redo
  eng.run("MATCH (p:Person {name:'Bob'}) SET p.name = 'Robert'");
  assert.equal(eng.run("MATCH (p:Person {name:'Robert'}) RETURN count(*)").rows[0][0], 1);
  assert.equal(eng.run("MATCH (p:Person {name:'Bob'}) RETURN count(*)").rows[0][0], 0);
  eng.store.undo();
  assert.equal(eng.run("MATCH (p:Person {name:'Bob'}) RETURN count(*)").rows[0][0], 1);
  eng.store.redo();
  assert.equal(eng.run("MATCH (p:Person {name:'Robert'}) RETURN count(*)").rows[0][0], 1);
  eng.run("MATCH (p:Person {name:'Robert'}) DETACH DELETE p");
  assert.equal(eng.store.indexLookup('Person', 'name', 'Robert').size, 0);
  eng.store.undo();
  assert.equal(eng.store.indexLookup('Person', 'name', 'Robert').size, 1);
  // MERGE uses the index and stays idempotent
  eng.run("MERGE (p:Person {name:'Zed'}) ON CREATE SET p.new = true");
  eng.run("MERGE (p:Person {name:'Zed'}) ON CREATE SET p.new = true");
  assert.equal(eng.run("MATCH (p:Person {name:'Zed'}) RETURN count(*)").rows[0][0], 1);
  // drop, if exists, export round trip keeps definitions
  const json = eng.store.toJSON(); assert.equal(json.indexes.length, 2);
  const e2 = fresh(); e2.store.load(json); assert.equal(e2.store.listIndexes().length, 2);
  eng.run('DROP INDEX person_name'); eng.run('DROP INDEX nope IF EXISTS');
  assert.throws(() => eng.run('DROP INDEX nope'), /No index/);
  assert.equal(eng.store.listIndexes().length, 1);
  eng.run("MATCH (p:Person {name:'Zed'}) SET p.age = 34");
  assert.throws(() => eng.run("CREATE CONSTRAINT FOR (p:Person) REQUIRE p.age IS UNIQUE"), /cannot create/i);
  assert.equal(eng.store.listIndexes().length, 1, 'failed constraint leaves nothing behind');
  assert.ok(eng.schemaText().includes('Indexes:'));
});

test('UNION, FOREACH, subqueries, reduce, temporal and ornull functions', () => {
  const eng = seeded();
  let r = eng.run("MATCH (p:Person) RETURN p.name AS name UNION MATCH (c:Company) RETURN c.name AS name");
  assert.equal(r.rows.length, 4);
  r = eng.run("RETURN 1 AS x UNION RETURN 1 AS x");
  assert.equal(r.rows.length, 1);
  r = eng.run("RETURN 1 AS x UNION ALL RETURN 1 AS x");
  assert.equal(r.rows.length, 2);
  assert.throws(() => eng.run("RETURN 1 AS x UNION RETURN 2 AS y"), /same column/);
  r = eng.run("MATCH (a:Person {name:'Alice'}) FOREACH (n IN ['Dan','Eve'] | CREATE (a)-[:KNOWS]->(:Person {name:n})) RETURN size([(a)-[:KNOWS]->(x) | x]) AS n");
  assert.equal(r.rows[0][0], 3); assert.equal(r.stats.nodesCreated, 2);
  r = eng.run("MATCH (p:Person) WHERE EXISTS { (p)-[:WORKS_AT]->(:Company) } RETURN count(p)");
  assert.equal(r.rows[0][0], 2);
  r = eng.run("MATCH (p:Person) WHERE EXISTS { MATCH (p)-[:KNOWS]->(q) WHERE q.age > 40 } RETURN p.name");
  assert.deepEqual(r.rows.map(x => x[0]), ['Bob']);
  r = eng.run("MATCH (p:Person) RETURN p.name, COUNT { (p)-[:KNOWS]->() } AS friends ORDER BY friends DESC LIMIT 1");
  assert.deepEqual(r.rows[0], ['Alice', 3]);
  r = eng.run("MATCH (c:Company) CALL { WITH c MATCH (p:Person)-[:WORKS_AT]->(c) RETURN count(p) AS staff } RETURN c.name, staff");
  assert.deepEqual(r.rows[0], ['Acme', 2]);
  r = eng.run("MATCH (a:Person {name:'Alice'}) RETURN [(a)-[:KNOWS]->(x) WHERE x.name STARTS WITH 'D' | x.name] AS ds, size([(a)-->() | 1]) AS deg");
  assert.deepEqual(r.rows[0], [['Dan'], 4]);
  r = eng.run("RETURN reduce(acc = 0, x IN [1,2,3] | acc + x) AS s, reduce(s = '', w IN ['a','b'] | s + w) AS t");
  assert.deepEqual(r.rows[0], [6, 'ab']);
  r = eng.run("RETURN date('2024-03-05') AS d, datetime({epochMillis: 0}) AS dt, toIntegerOrNull('x') AS n, toFloatOrNull('2.5') AS f, isEmpty([]) AS e, size(randomUUID()) AS u");
  assert.deepEqual(r.rows[0], ['2024-03-05', '1970-01-01T00:00:00.000Z', null, 2.5, true, 36]);
  assert.equal(eng.run("MATCH (p:Person) RETURN percentileDisc(p.age, 0.5)").rows[0][0], 34);
  // USING hints are accepted and ignored
  assert.equal(eng.run("MATCH (p:Person) USING INDEX p:Person(name) WHERE p.name = 'Alice' RETURN p.age").rows[0][0], 34);
  const ex = eng.run("EXPLAIN MATCH (c:Company) CALL { WITH c RETURN 1 AS one } RETURN c UNION MATCH (c:City) RETURN c");
  assert.ok(ex.plan.some(s => s.startsWith('Apply')) && ex.plan.some(s => s.startsWith('Union')));
});

test('csv import for nodes and relationships', () => {
  const eng = fresh();
  const nodes = 'id,name,age,remote\n1,"Ann, A.",30,true\n2,Ben,25,false\n3,Cy,,true\n';
  let r = E.importCSV(eng.store, { csv: nodes, mode: 'nodes', label: 'Person', idProperty: 'id' });
  assert.equal(r.nodesCreated, 3);
  assert.deepEqual(eng.run("MATCH (p:Person {id: 1}) RETURN p.name, p.age, p.remote").rows[0], ['Ann, A.', 30, true]);
  assert.equal(eng.run("MATCH (p:Person {id: 3}) RETURN p.age").rows[0][0], null);
  r = E.importCSV(eng.store, { csv: 'id;name\n1;Anne\n4;Dee\n', mode: 'nodes', label: 'Person', idProperty: 'id' });
  assert.equal(r.nodesCreated, 1); assert.equal(r.nodesUpdated, 1);
  assert.equal(eng.run("MATCH (p:Person {id: 1}) RETURN p.name").rows[0][0], 'Anne');
  r = E.importCSV(eng.store, { csv: 'from\tto\tsince\n1\t2\t2020\n2\t9\t2021\n', mode: 'rels', type: 'KNOWS', from: { label: 'Person', property: 'id', column: 'from' }, to: { label: 'Person', property: 'id', column: 'to' } });
  assert.equal(r.relationshipsCreated, 1); assert.equal(r.skipped, 1);
  assert.equal(eng.run("MATCH (:Person {id:1})-[k:KNOWS]->(:Person {id:2}) RETURN k.since").rows[0][0], 2020);
  assert.throws(() => E.importCSV(eng.store, { csv: 'a,b\n1,2', mode: 'rels', type: 'X', from: { label: 'P', column: 'zz' }, to: { label: 'P', column: 'b' } }), /not found/);
});

test('write detection and agent write policy', async () => {
  const eng = seeded(); const bus = eng.bus;
  assert.equal(E.isWriteQuery(E.parse('MATCH (n) RETURN n')), false);
  assert.equal(E.isWriteQuery(E.parse('MATCH (n) SET n.x = 1')), true);
  assert.equal(E.isWriteQuery(E.parse('CREATE INDEX FOR (n:A) ON (n.b)')), true);
  assert.equal(E.isWriteQuery(E.parse('SHOW INDEXES')), false);
  assert.equal(E.isWriteQuery(E.parse('MATCH (n) CALL { WITH n SET n.y = 1 } RETURN n')), true);
  bus.policy.writes = 'deny';
  let r = await bus.dispatch('query_run', { cypher: 'MATCH (n) RETURN count(n)' }, { source: 'agent' });
  assert.equal(r.ok, true, 'reads allowed in read-only mode');
  r = await bus.dispatch('query_run', { cypher: 'CREATE (:X)' }, { source: 'agent' });
  assert.equal(r.ok, false); assert.match(r.error, /read-only/);
  r = await bus.dispatch('graph_create_node', { labels: ['X'] }, { source: 'agent' });
  assert.equal(r.ok, false);
  r = await bus.dispatch('graph_create_node', { labels: ['X'] }, { source: 'user' });
  assert.equal(r.ok, true, 'policy applies to the agent only');
  bus.policy.writes = 'confirm'; const asked = [];
  bus.confirm = async (name, args) => { asked.push(name); return name !== 'graph_delete'; };
  r = await bus.dispatch('graph_set', { id: 0, props: { z: 1 } }, { source: 'agent' });
  assert.equal(r.ok, true);
  r = await bus.dispatch('graph_delete', { nodeIds: [0] }, { source: 'agent' });
  assert.equal(r.ok, false); assert.match(r.error, /declined/);
  assert.deepEqual(asked, ['graph_set', 'graph_delete']);
  assert.ok(eng.store.nodes.has(0));
  assert.ok(bus.list().find(c => c.name === 'query_run').mutates === 'depends');
});

test('communities, dijkstra, generator, history', async () => {
  const eng = fresh();
  eng.script("CREATE (a:P {name:'a'}),(b:P {name:'b'}),(c:P {name:'c'}),(d:P {name:'d'}),(e:P {name:'e'}),(f:P {name:'f'}) CREATE (a)-[:R {w:1}]->(b),(b)-[:R {w:1}]->(c),(c)-[:R {w:1}]->(a),(d)-[:R {w:1}]->(e),(e)-[:R {w:1}]->(f),(f)-[:R {w:1}]->(d),(c)-[:R {w:10}]->(d),(a)-[:R {w:1}]->(f)");
  const comm = E.communities(eng.store); assert.equal(new Set(comm.values()).size, 2, 'two triangles');
  let r = eng.run("MATCH (a:P {name:'c'}), (b:P {name:'d'}) CALL algo.dijkstra(a, b, 'w') YIELD path, cost RETURN cost, [n IN nodes(path) | n.name] AS names");
  assert.equal(r.rows[0][0], 3); assert.deepEqual(r.rows[0][1], ['c', 'a', 'f', 'd']);
  r = eng.run("MATCH (a:P {name:'c'}), (b:P {name:'d'}) CALL algo.dijkstra(a, b) YIELD cost RETURN cost");
  assert.equal(r.rows[0][0], 1, 'unweighted takes the direct hop');
  r = await eng.bus.dispatch('algo_communities', { writeProperty: 'community' });
  assert.equal(r.result.count, 2); assert.equal(eng.run("MATCH (n:P) RETURN count(DISTINCT n.community)").rows[0][0], 2);
  r = await eng.bus.dispatch('algo_shortest_path', { from: 2, to: 3, weightProperty: 'w' }); assert.equal(r.result.cost, 3); assert.equal(r.result.hops, 3);
  r = await eng.bus.dispatch('graph_history', {}); assert.ok(r.result.transactions.length >= 2 && r.result.transactions[0].changes > 0);
  const e2 = fresh(); r = await e2.bus.dispatch('io_generate', { nodes: 2000, degree: 3, seed: 5 });
  assert.equal(r.result.nodes, 2000); assert.ok(r.result.relationships > 3000, 'enough rels');
  assert.equal(e2.run('MATCH (n) RETURN count(n)').rows[0][0], 2000);
  assert.throws(() => E.generateGraph(e2.store, { nodes: 1e6 }), /between/);
  const t = Date.now(); E.communities(e2.store); assert.ok(Date.now() - t < 2000, 'communities on 2k nodes is quick');
});

test('guardrails: time limit, row cap, cartesian warning, profile', () => {
  const eng = fresh(); E.generateGraph(eng.store, { nodes: 3000, degree: 3, seed: 3 });
  const before = eng.store.nodes.size; const t = Date.now();
  assert.throws(() => E.runQuery(eng.store, 'MATCH (a), (b), (c) CREATE (:Boom) RETURN count(*)', {}, { timeoutMs: 300 }), e => ['timeout', 'too_many_rows'].includes(e.code) && /LIMIT|Narrow/.test(e.hint));
  assert.ok(Date.now() - t < 5000, 'stopped promptly (' + (Date.now() - t) + ' ms)');
  assert.equal(eng.store.nodes.size, before, 'nothing written');
  assert.throws(() => E.runQuery(eng.store, 'UNWIND range(1, 50000) AS x UNWIND range(1, 100) AS y RETURN count(*)', {}, { maxRows: 100000 }), e => e.code === 'too_many_rows');
  assert.throws(() => eng.run('RETURN size(range(1, 100000000))'), /10,000,000/);
  let w = eng.run('EXPLAIN MATCH (a:Person), (b:Company) RETURN a, b');
  assert.ok(w.warnings.some(x => x.includes('cartesian')), JSON.stringify(w.warnings));
  w = eng.run('EXPLAIN MATCH (a:Person)-[:WORKS_AT]->(b:Company) RETURN a, b');
  assert.ok(!w.warnings.some(x => x.includes('cartesian')));
  w = eng.run('EXPLAIN MATCH (a:Person) WITH a LIMIT 1 MATCH (a)-->(x), (b:Company) RETURN x, b');
  assert.ok(!w.warnings.some(x => x.includes('cartesian')), 'one side is bound by an earlier clause');
  const p = eng.run('PROFILE MATCH (p:Person)-[:KNOWS]->(q) WITH p, count(q) AS n RETURN max(n) AS top');
  assert.equal(p.profile.length, 3); assert.ok(p.profile[0].step.startsWith('MATCH (p:Person)'), p.profile[0].step);
  assert.ok(p.profile[0].rows > 0); assert.equal(p.profile[2].rows, 1); assert.equal(p.rows.length, 1);
  assert.equal(eng.run('WITH 1 AS profile RETURN profile').rows[0][0], 1, 'profile stays usable as a name');
  const u = eng.run('PROFILE RETURN 1 AS x UNION RETURN 2 AS x'); assert.equal(u.profile.length, 2); assert.ok(u.profile[1].step.startsWith('[part 2]'));
});

test('full-text and vector indexes, namespaced and apoc functions', async () => {
  const eng = fresh();
  eng.run("CREATE (:Doc {title:'Graph databases in practice', body:'Neo4j and property graphs'}), (:Doc {title:'Cooking with Montréal bagels', body:'Wood-fired ovens'}), (:Doc {title:'Graph layout algorithms', body:'Force-directed drawing, Barnes-Hut'}), (:Note {title:'graph'})");
  eng.run('CREATE FULLTEXT INDEX docs FOR (d:Doc) ON EACH [d.title, d.body]');
  const q = (text, ret = 'node.title') => eng.run(`CALL db.index.fulltext.queryNodes('docs', $q) YIELD node, score RETURN ${ret}`, { q: text }).rows;
  let r = q('graph', 'node.title, score'); assert.equal(r.length, 2); assert.ok(r[0][1] > 0);
  assert.deepEqual(q('montreal').map(x => x[0]), ['Cooking with Montréal bagels'], 'accent-insensitive');
  assert.equal(q('algo*').length, 1, 'prefix');
  assert.equal(q('grpah~').length, 2, 'fuzzy');
  assert.deepEqual(q('+graph -layout').map(x => x[0]), ['Graph databases in practice'], 'required and excluded');
  assert.equal(q('"force directed"').length, 1, 'phrase');
  assert.equal(q('graph AND databases').length, 1, 'AND');
  eng.run("CREATE (:Doc {title:'Another graph story'})"); assert.equal(q('graph').length, 3, 'index follows writes');
  eng.store.undo(); assert.equal(q('graph').length, 2, 'and undo');
  assert.throws(() => eng.run("CALL db.index.fulltext.queryNodes('dcos', 'x') YIELD node RETURN node"), e => /docs/.test(e.hint));
  assert.ok(eng.run('SHOW FULLTEXT INDEXES').rows.some(x => x[0] === 'docs' && x[1] === 'FULLTEXT'));
  const e2 = fresh(); e2.store.load(eng.store.toJSON());
  assert.equal(e2.run("CALL db.index.fulltext.queryNodes('docs', 'bagels') YIELD node RETURN count(*)").rows[0][0], 1, 'definition survives export/import');
  eng.run("CREATE VECTOR INDEX emb IF NOT EXISTS FOR (d:Doc) ON (d.embedding) OPTIONS {indexConfig: {`vector.dimensions`: 3, `vector.similarity_function`: 'cosine'}}");
  eng.run('MATCH (d:Doc) WITH d ORDER BY d.title WITH collect(d) AS docs UNWIND range(0, size(docs) - 1) AS i WITH docs[i] AS d, i SET d.embedding = [toFloat(i), 1.0, 0.5]');
  r = eng.run("CALL db.index.vector.queryNodes('emb', 2, [2.0, 1.0, 0.5]) YIELD node, score RETURN node.embedding, score").rows;
  assert.equal(r.length, 2); assert.deepEqual(r[0][0], [2, 1, 0.5]); assert.ok(Math.abs(r[0][1] - 1) < 1e-9);
  assert.throws(() => eng.run("CALL db.index.vector.queryNodes('emb', 2, [1.0, 2.0]) YIELD node RETURN node"), /3-dimensional/);
  assert.equal(eng.run('RETURN vector.similarity.cosine([1, 0], [0, 1]) AS c, vector.similarity.euclidean([0, 0], [3, 4]) AS e').rows[0].join(','), '0.5,' + (1 / 26));
  assert.deepEqual(eng.run("RETURN apoc.text.join(['a', 'b'], '-'), apoc.coll.toSet([1, 1, 2]), apoc.text.levenshteinDistance('kitten', 'sitting'), apoc.coll.sum([1, 2, 3.5])").rows[0], ['a-b', [1, 2], 3, 6.5]);
  assert.throws(() => eng.run("RETURN apoc.text.joni(['a'])"), e => /apoc\.text\.join/.test(e.hint));
  const demo = fresh(); demo.loadDemo();
  let s = await demo.bus.dispatch('search_fulltext', { query: 'amra~' }); assert.ok(s.ok && s.result.hits.some(h => h.name.startsWith('Amara')), JSON.stringify(s));
  s = await demo.bus.dispatch('search_fulltext', { query: 'valpar*' }); assert.equal(s.result.hits[0].name, 'Valparaíso');
  const plain = fresh(); plain.run("CREATE (:Thing {title: 'Blue whale'}), (:Other {name: 'Whale shark'})");
  s = await plain.bus.dispatch('search_fulltext', { query: 'whale' }); assert.equal(s.result.hits.length, 2, 'fallback covers name and title on any label');
});

test('checkpoints save, list, restore and delete', async () => {
  const eng = seeded(); const mem = new Map();
  const storage = { get: async k => mem.has(k) ? JSON.parse(mem.get(k)) : null, set: async (k, v) => { mem.set(k, JSON.stringify(v)); }, del: async k => { mem.delete(k); } };
  E.registerCheckpointCommands(eng.bus, eng.store, storage);
  let r = await eng.bus.dispatch('db_checkpoint_save', { name: 'clean' }); assert.equal(r.result.saved, 'clean');
  eng.run('MATCH (n) DETACH DELETE n'); assert.equal(eng.store.nodes.size, 0);
  r = await eng.bus.dispatch('db_checkpoint_list', {}); assert.equal(r.result.checkpoints[0].name, 'clean');
  r = await eng.bus.dispatch('db_checkpoint_restore', { name: 'clen' }); assert.equal(r.ok, false); assert.match(r.hint, /clean/);
  r = await eng.bus.dispatch('db_checkpoint_restore', { name: 'clean' }); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(eng.store.nodes.size, 4);
  r = await eng.bus.dispatch('db_checkpoint_list', {}); assert.equal(r.result.checkpoints.length, 2, 'automatic backup before restore');
  assert.ok(r.result.checkpoints.some(c => c.name.startsWith('before restore') && c.nodes === 0));
  eng.bus.policy.writes = 'deny';
  r = await eng.bus.dispatch('db_checkpoint_delete', { name: 'clean' }, { source: 'agent' }); assert.equal(r.ok, false, 'read-only agents cannot delete');
  r = await eng.bus.dispatch('db_checkpoint_save', { name: 'agent-save' }, { source: 'agent' }); assert.equal(r.ok, true, 'saving is allowed read-only');
  eng.bus.policy.writes = 'auto'; r = await eng.bus.dispatch('db_checkpoint_delete', { name: 'clean' }); assert.equal(r.ok, true);
});

test('schema changes are part of undo, redo and rollback', async () => {
  const eng = fresh(); eng.run("CREATE (:U {name: 'x'})"); eng.run('CREATE INDEX u_name FOR (u:U) ON (u.name)');
  let r = await eng.bus.dispatch('graph_undo', {}); assert.match(r.result.undone, /CREATE INDEX/);
  assert.equal(eng.store.listIndexes().length, 0); assert.equal(eng.store.labelIndex.get('U').size, 1, 'the data change before it is kept');
  await eng.bus.dispatch('graph_redo', {}); assert.equal(eng.store.listIndexes().length, 1);
  eng.run('DROP INDEX u_name'); assert.equal(eng.store.listIndexes().length, 0); eng.store.undo(); assert.equal(eng.store.listIndexes()[0].name, 'u_name');
  eng.run('CREATE FULLTEXT INDEX ft FOR (u:U) ON EACH [u.name]'); eng.store.undo(); assert.ok(!eng.store.fulltext.has('ft'));
  const s = await eng.bus.dispatch('io_run_script', { script: "CREATE CONSTRAINT uq FOR (u:U) REQUIRE u.name IS UNIQUE; CREATE (:U {name: 'y'}); RETURN nosuchfn(1);" });
  assert.equal(s.ok, false); assert.ok(!eng.store.listIndexes().some(i => i.name === 'uq'), 'a failed script leaves no constraint behind');
  eng.run('CREATE CONSTRAINT uq FOR (u:U) REQUIRE u.name IS UNIQUE'); assert.equal(eng.store.listIndexes().filter(i => i.unique).length, 1);
});

test('variable-length patterns are unbounded like Neo4j, with a depth guard', () => {
  const deep = fresh(); deep.run('UNWIND range(0, 3100) AS k CREATE (:D {k: k})'); deep.run('CREATE INDEX FOR (d:D) ON (d.k)');
  deep.run('UNWIND range(0, 3099) AS k MATCH (a:D {k: k}), (b:D {k: k + 1}) CREATE (a)-[:N]->(b)');
  assert.deepEqual(deep.run('MATCH p = (:D {k: 0})-[:N*..2000]->(x:D {k: 2000}) RETURN length(p)').rows, [[2000]]);
  assert.throws(() => deep.run('MATCH p = (:D {k: 0})-[:N*]->(:D {k: 3100}) RETURN length(p)'), e => e.code === 'too_deep' && /upper bound/.test(e.hint));
  assert.deepEqual(deep.run('MATCH (a:D {k: 0}), (b:D {k: 3100}) MATCH p = shortestPath((a)-[*]-(b)) RETURN length(p)').rows, [[3100]], 'shortestPath has no hop cap');
});

test('Cypher export round-trips awkward data and re-imports quickly', () => {
  const eng = fresh();
  eng.run("CREATE (a:`Odd``Label`:Person {name: 'q \\' \"dq\" \\\\ back', multi: 'l1\\nl2', ctl: '\\u0001x', tags: ['x', 'y'], n: 1.5, flag: false, on: true, _id: 'user-id', __gw_id: 7, uni: 'Valparaíso 東京'}), (b {name: 'no label'}), (a)-[:`REL``TYPE` {w: 2, ok: true}]->(b), (b)-[:SELF]->(b)");
  eng.run('CREATE INDEX FOR (p:Person) ON (p.name)'); eng.run('CREATE CONSTRAINT uni_uq FOR (p:Person) REQUIRE p.uni IS UNIQUE');
  eng.run('CREATE FULLTEXT INDEX ft FOR (p:Person) ON EACH [p.name, p.multi]');
  eng.run("CREATE VECTOR INDEX vec FOR (p:Person) ON (p.emb) OPTIONS {indexConfig: {`vector.dimensions`: 2, `vector.similarity_function`: 'cosine'}}");
  const script = E.exportCypher(eng.store);
  assert.ok(script.includes('`__gw_id_`'), 'the temporary key avoids existing property names');
  const copy = fresh(); copy.script(script);
  const dump = en => ({ nodes: [...en.store.nodes.values()].map(n => JSON.stringify([[...n.labels].sort(), Object.keys(n.props).sort().map(k => [k, n.props[k]])])).sort(), rels: [...en.store.rels.values()].map(r => JSON.stringify([r.type, en.store.nodes.get(r.start).props.name, en.store.nodes.get(r.end).props.name, r.props])).sort(), idx: en.store.listIndexes().map(i => i.name + ':' + i.type).sort() });
  assert.deepEqual(dump(copy), dump(eng));
  assert.ok(!JSON.stringify(copy.schema()).includes('__GW_Import'), 'no trace of the import label');
  const big = fresh(); E.generateGraph(big.store, { nodes: 3000, degree: 3, seed: 5 }); const t = Date.now();
  const again = fresh(); again.script(E.exportCypher(big.store));
  assert.equal(again.store.rels.size, big.store.rels.size); assert.ok(Date.now() - t < 5000, `re-import took ${Date.now() - t} ms`);
});

test('JSON import reports what it had to skip', () => {
  const eng = fresh();
  let r = eng.store.load({ nodes: [{ id: 1, labels: ['A'], props: { ok: 1, bad: { nested: true } } }, { id: 1, labels: ['B'], props: {} }, { id: 2, labels: ['A'], props: JSON.parse('{"__proto__": 5, "x": 2}') }], rels: [{ id: 1, type: 'R', start: 1, end: 99, props: {} }, { id: 2, type: 'R', start: 1, end: 2, props: {} }, { id: 2, type: 'R', start: 2, end: 1, props: {} }] });
  assert.equal(r.nodes, 2); assert.equal(r.rels, 1); assert.equal(r.warnings.length, 4, JSON.stringify(r.warnings));
  assert.deepEqual(eng.store.nodes.get(1).props, { ok: 1 }); assert.deepEqual(Object.keys(eng.store.nodes.get(2).props), ['x']);
  r = eng.store.load({ nodes: [{ id: 'a', labels: ['P'], props: { name: 'A' } }, { id: 'b', labels: ['P'], props: { name: 'B' } }], rels: [{ id: 'r1', type: 'KNOWS', start: 'a', end: 'b' }] });
  assert.equal(r.nodes, 2); assert.equal(r.rels, 1, 'string ids are remapped'); assert.equal(eng.run("MATCH (:P {name: 'A'})-[:KNOWS]->(b) RETURN b.name").rows[0][0], 'B');
  assert.equal(eng.store.undoStack.length, 0, 'a replacing load is not undoable');
  assert.throws(() => eng.run('CREATE (n:X) SET n.`__proto__` = 1'), /__proto__/);
});

test('the linter only checks property names on nodes and relationships', () => {
  const eng = seeded();
  assert.deepEqual(eng.run('WITH {k: 1} AS m RETURN m.k').warnings, []);
  assert.deepEqual(eng.run("RETURN date('2024-01-15').year AS y, duration('P1D').days AS d").warnings, []);
  assert.ok(eng.run('MATCH (n:Person) RETURN n.nmae').warnings.some(w => w.includes('nmae')));
  assert.ok(eng.run('MATCH (n:Person) WITH n AS m RETURN m.nmae').warnings.some(w => w.includes('nmae')), 'aliases of nodes are still checked');
  const explained = eng.run('EXPLAIN MATCH (n:Person|City {name: $x}) RETURN n').plan.join(' ');
  assert.match(explained, /Person\|City/);
});
