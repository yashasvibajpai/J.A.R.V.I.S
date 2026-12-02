type Schema =
  | { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false }
  | { type: 'array'; items: Schema; minItems?: number }
  | { type: 'string'; enum?: string[]; minLength?: number }
  | { type: 'integer'; minimum: number }
  | { type: 'boolean' };

const string: Schema = { type: 'string' };
const nonempty: Schema = { type: 'string', minLength: 1 };
const boolean: Schema = { type: 'boolean' };
const choice = (...values: string[]): Schema => ({ type: 'string', enum: values });
const array = (items: Schema, minItems?: number): Schema => ({ type: 'array', items, minItems });
const object = (properties: Record<string, Schema>, optional: string[] = []): Schema => ({
  type: 'object', properties, required: Object.keys(properties).filter(key => !optional.includes(key)), additionalProperties: false,
});
const paragraph = object({ text: nonempty, claimIds: array(nonempty, 1) });

export const researchSchemas = {
  deep_plan: object({ questions: array(object({
    lens: choice('breadth', 'depth', 'tangent'), question: nonempty, rationale: nonempty,
    answerEvidence: string, counterEvidence: string, query: string,
  }, ['answerEvidence', 'counterEvidence', 'query']), 1) }),
  deep_review: object({
    claims: array(object({
      claimId: string, text: nonempty,
      evidence: array(object({ sourceId: nonempty, locator: nonempty, quote: nonempty, relation: choice('supports', 'contradicts', 'qualifies') }), 1),
    }, ['claimId'])),
    answered: boolean, nextQuery: string, reason: string, tangentOutOfScope: boolean,
    tangent: object({ question: nonempty, rationale: nonempty, sourceId: nonempty }),
  }, ['answered', 'nextQuery', 'reason', 'tangentOutOfScope', 'tangent']),
  deep_verify: object({ audits: array(object({
    claimId: nonempty, validLinks: array({ type: 'integer', minimum: 0 }), reason: string,
  }, ['reason'])) }),
  deep_synthesize: object({
    title: nonempty, scope: nonempty,
    summary: array(paragraph),
    sections: array(object({ heading: nonempty, points: array(paragraph, 1) })),
    implications: array(paragraph),
  }, ['title', 'scope']),
  deep_check_briefing: object({ accepted: array(nonempty), rejected: array(object({ id: nonempty, reason: nonempty })) }, ['rejected']),
} satisfies Record<string, Schema>;

export type ResearchPhase = keyof typeof researchSchemas;
export type ResearchOutputCheck = (output: Record<string, unknown>) => void;
export type ResearchResponseFailure = 'empty_response' | 'reasoning_only' | 'truncated' | 'invalid_json' | 'invalid_schema';

export function isResearchPhase(value: string): value is ResearchPhase {
  return Object.hasOwn(researchSchemas, value);
}

export class ResearchResponseError extends Error {
  constructor(readonly outcome: ResearchResponseFailure, message: string) {
    super(message);
  }
}

function schemaMismatch(schema: Schema, value: unknown, path: string): string | undefined {
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return `${path} must be an object`;
      const record = value as Record<string, unknown>;
      for (const key of schema.required) {
        if (!Object.hasOwn(record, key)) return `${path}.${key} is required`;
      }
      for (const [key, item] of Object.entries(record)) {
        if (!Object.hasOwn(schema.properties, key) || (item === null && !schema.required.includes(key))) continue;
        const mismatch = schemaMismatch(schema.properties[key], item, `${path}.${key}`);
        if (mismatch) return mismatch;
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(value) || value.length < (schema.minItems ?? 0)) return `${path} must be an array of the required size`;
      for (const [index, item] of value.entries()) {
        const mismatch = schemaMismatch(schema.items, item, `${path}[${index}]`);
        if (mismatch) return mismatch;
      }
      return;
    }
    case 'string':
      if (typeof value !== 'string' || value.trim().length < (schema.minLength ?? 0) ||
        (schema.enum && !schema.enum.includes(value))) return `${path} has an invalid string value`;
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < schema.minimum) return `${path} has an invalid index`;
      return;
    case 'boolean':
      if (typeof value !== 'boolean') return `${path} must be a boolean`;
  }
}

export function validateResearchResponse(response: string, finishReason?: string, phase?: ResearchPhase, check?: ResearchOutputCheck): string {
  if (finishReason === 'length' || finishReason === 'max_tokens') {
    throw new ResearchResponseError('truncated', 'Model reached its output limit before completing the answer');
  }
  let answer = response.trim();
  if (/^<think>/i.test(answer)) {
    answer = answer.replace(/^(?:<think>[\s\S]*?<\/think>\s*)+/i, '');
    if (!answer || /^<think>/i.test(answer)) {
      throw new ResearchResponseError('reasoning_only', 'Model returned reasoning without a final answer');
    }
  }
  if (!answer) throw new ResearchResponseError('empty_response', 'Model returned no final answer');
  if (!phase) return answer;
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(answer);
  if (fenced) answer = fenced[1];
  let output: unknown;
  try {
    output = JSON.parse(answer);
  } catch {
    throw new ResearchResponseError('invalid_json', 'Model final answer is not valid JSON');
  }
  const mismatch = schemaMismatch(researchSchemas[phase], output, '$');
  if (mismatch) throw new ResearchResponseError('invalid_schema', `${phase} response rejected: ${mismatch}`);
  try {
    check?.(output as Record<string, unknown>);
  } catch (error) {
    throw new ResearchResponseError('invalid_schema', `${phase} response rejected: ${error instanceof Error ? error.message : String(error)}`);
  }
  return answer;
}
