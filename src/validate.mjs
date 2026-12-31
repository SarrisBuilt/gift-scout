// The shapes the AI has to answer in, and the check that it did. Runs on every answer, whatever the provider promised.
const str = (maxLength, minLength = 0) => ({ type: 'string', minLength, maxLength });
const maybe = (schema) => ({ ...schema, type: [schema.type, 'null'] });
const list = (items, maxItems, minItems = 0) => ({ type: 'array', items, minItems, maxItems });
const obj = (properties, optional = []) => ({ type: 'object', properties, required: Object.keys(properties).filter((k) => !optional.includes(k)), additionalProperties: false });

export const ANGLES = obj({ angles: list(obj({ name: str(200, 1), look_for: str(1000), where: str(1000) }), 12, 1) });
export const FINDS = obj({ finds: list(obj({
  title: str(400, 1), url: str(3000), shop: str(200), price: { type: ['number', 'null'], minimum: 0, maximum: 1e7 }, why: str(2000), unusual: str(2000),
  arrives_in_time: { type: 'string', enum: ['yes', 'no', 'unknown'] }, delivery_evidence: str(1000),
}), 25) });
export const PICKS = obj({ picks: list(obj({ id: { type: 'integer', minimum: 0 }, why: str(2000), unusual: str(2000), watch_out: str(2000) }), 60) });
const UPDATES = {
  relation: maybe(str(200)), age_note: maybe(str(200)), interests: maybe(str(1500)), loves: maybe(str(1500)), avoid: maybe(str(1500)), sizes: maybe(str(600)),
  allergies: maybe(str(600)), stores: maybe(str(600)), owns: maybe(str(1500)), notes: maybe(str(1500)), budget_max: { type: ['integer', 'null'], minimum: 1, maximum: 100_000 },
};
export const PROFILE_TURN = obj({
  message: str(3000, 1), done: { type: 'boolean' }, updates: obj(UPDATES, Object.keys(UPDATES)),
  suggested_past_gifts: list(obj({ title: str(300, 1), verdict: str(500) }), 12),
});

const BOUNDS = ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'];
/** The form the providers accept: closed objects with every key required, and no limits. Those are checked here instead. */
export function providerSchema(s) {
  const out = Object.fromEntries(Object.entries(s).filter(([k]) => !BOUNDS.includes(k)));
  if (s.properties) { out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, providerSchema(v)])); out.required = Object.keys(s.properties); }
  if (s.items) out.items = providerSchema(s.items);
  return out;
}

/** For a model that cannot be held to a schema: the same, in words. */
export const jsonOnly = (schema) => `\n\nAnswer with one JSON object and nothing else. It must match this JSON schema:\n${JSON.stringify(schema)}`;

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const fits = (v, t) => (t === 'integer' ? Number.isInteger(v) : t === 'number' ? Number.isFinite(v) : typeOf(v) === t);
/** Returns the value, or throws an Error naming the first place that is wrong. The bad value itself is never repeated. */
export function validate(s, v, at = 'answer') {
  const no = (why) => { throw new Error(`${at} ${why}`); };
  const types = [s.type].flat();
  if (!types.some((t) => fits(v, t))) no(`should be ${types.join(' or ')}`);
  if (s.enum && !s.enum.includes(v)) no('is not one of the allowed values');
  if (typeof v === 'number' && (v < (s.minimum ?? -Infinity) || v > (s.maximum ?? Infinity))) no('is out of range');
  if (typeof v === 'string' && (v.length < (s.minLength ?? 0) || v.length > (s.maxLength ?? Infinity))) no('has the wrong length');
  if (Array.isArray(v)) {
    if (v.length < (s.minItems ?? 0) || v.length > (s.maxItems ?? Infinity)) no('has the wrong number of items');
    v.forEach((x, i) => validate(s.items, x, `${at}[${i}]`));
  } else if (typeOf(v) === 'object') {
    for (const k of s.required) if (!Object.hasOwn(v, k)) no(`is missing ${k}`);
    for (const k of Object.keys(v)) { if (!Object.hasOwn(s.properties, k)) no('has a field that does not belong there'); validate(s.properties[k], v[k], `${at}.${k}`); }
  }
  return v;
}
