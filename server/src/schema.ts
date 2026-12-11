// The JSON Schema of an input or an output of a package (2.7, runner #4): the keywords the manifests use, checked
// without a dependency. A keyword not listed here is ignored, as a validator that does not know it would.

export type Schema = Record<string, unknown>;

const MAX_PROBLEMS = 20;

const typeOf = (value: unknown): string => {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
    return typeof value;
};

const fits = (actual: string, wanted: unknown) => {
    const list = Array.isArray(wanted) ? wanted : [wanted];
    return list.some((type) => type === actual || (type === 'number' && actual === 'integer'));
};

const isSchema = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value);

/** What is wrong with a value for a schema (`path: what`), at most 20; none: it fits. */
export function validate(schema: Schema, value: unknown): string[] {
    const problems: string[] = [];
    const say = (path: string, what: string) => {
        if (problems.length < MAX_PROBLEMS) problems.push(`${path || '/'}: ${what}`);
    };
    const check = (rule: Schema, current: unknown, path: string) => {
        if (problems.length >= MAX_PROBLEMS) return;
        const actual = typeOf(current);
        if (rule.type !== undefined && !fits(actual, rule.type)) return say(path, `must be ${Array.isArray(rule.type) ? rule.type.join(' or ') : String(rule.type)}`);
        if (Array.isArray(rule.enum) && !rule.enum.some((item) => JSON.stringify(item) === JSON.stringify(current))) say(path, 'is not one of the allowed values');
        if ('const' in rule && JSON.stringify(rule.const) !== JSON.stringify(current)) say(path, 'is not the allowed value');
        if (typeof current === 'string') {
            if (typeof rule.minLength === 'number' && current.length < rule.minLength) say(path, `shorter than ${rule.minLength}`);
            if (typeof rule.maxLength === 'number' && current.length > rule.maxLength) say(path, `longer than ${rule.maxLength}`);
            if (typeof rule.pattern === 'string') {
                try {
                    if (!new RegExp(rule.pattern, 'u').test(current)) say(path, 'does not match the pattern');
                } catch {
                    // A pattern that is not a regular expression: ignored.
                }
            }
        }
        if (typeof current === 'number') {
            if (typeof rule.minimum === 'number' && current < rule.minimum) say(path, `less than ${rule.minimum}`);
            if (typeof rule.maximum === 'number' && current > rule.maximum) say(path, `more than ${rule.maximum}`);
        }
        if (Array.isArray(current)) {
            if (typeof rule.minItems === 'number' && current.length < rule.minItems) say(path, `fewer than ${rule.minItems} items`);
            if (typeof rule.maxItems === 'number' && current.length > rule.maxItems) say(path, `more than ${rule.maxItems} items`);
            if (isSchema(rule.items)) current.forEach((item, index) => check(rule.items as Schema, item, `${path}/${index}`));
        }
        if (actual === 'object') {
            const object = current as Record<string, unknown>;
            if (Array.isArray(rule.required)) for (const name of rule.required) if (typeof name === 'string' && !(name in object)) say(`${path}/${name}`, 'is required');
            const properties = isSchema(rule.properties) ? rule.properties as Record<string, unknown> : {};
            for (const [name, item] of Object.entries(object)) {
                const own = properties[name];
                if (isSchema(own)) check(own, item, `${path}/${name}`);
                else if (rule.additionalProperties === false) say(`${path}/${name}`, 'is not allowed');
                else if (isSchema(rule.additionalProperties)) check(rule.additionalProperties, item, `${path}/${name}`);
            }
        }
    };
    check(schema, value, '');
    return problems;
}

/** Whether a value can be the schema of an input or an output: an object schema. */
export const isObjectSchema = (value: unknown): value is Schema => isSchema(value) && value.type === 'object';
