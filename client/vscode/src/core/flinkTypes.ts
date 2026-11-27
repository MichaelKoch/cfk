import type { FlinkDataType } from './types';

export type FlinkDataTypeInput = Omit<FlinkDataType, 'display' | 'elementType' | 'keyType' | 'valueType' | 'fields'> & {
  elementType?: FlinkDataType;
  keyType?: FlinkDataType;
  valueType?: FlinkDataType;
  fields?: { name: string; type: FlinkDataType; description?: string }[];
};

const MAX_LENGTH = 2147483647;

/** Renders a type in Flink SQL syntax, e.g. STRING, DECIMAL(10, 2), TIMESTAMP(3) NOT NULL. */
function renderBody(t: FlinkDataTypeInput): string {
  const p = t.precision;
  switch (t.root) {
    case 'INTEGER':
      return 'INT';
    case 'VARCHAR':
      return t.length === MAX_LENGTH || t.length === undefined ? 'STRING' : `VARCHAR(${t.length})`;
    case 'CHAR':
      return t.length !== undefined ? `CHAR(${t.length})` : 'CHAR';
    case 'VARBINARY':
      return t.length === MAX_LENGTH || t.length === undefined ? 'BYTES' : `VARBINARY(${t.length})`;
    case 'BINARY':
      return t.length !== undefined ? `BINARY(${t.length})` : 'BINARY';
    case 'DECIMAL':
      return p !== undefined ? `DECIMAL(${p}, ${t.scale ?? 0})` : 'DECIMAL';
    case 'TIME_WITHOUT_TIME_ZONE':
      return p !== undefined ? `TIME(${p})` : 'TIME';
    case 'TIMESTAMP_WITHOUT_TIME_ZONE':
      return p !== undefined ? `TIMESTAMP(${p})` : 'TIMESTAMP';
    case 'TIMESTAMP_WITH_TIME_ZONE':
      return p !== undefined ? `TIMESTAMP(${p}) WITH TIME ZONE` : 'TIMESTAMP WITH TIME ZONE';
    case 'TIMESTAMP_WITH_LOCAL_TIME_ZONE':
      return p !== undefined ? `TIMESTAMP_LTZ(${p})` : 'TIMESTAMP_LTZ';
    case 'INTERVAL_YEAR_MONTH':
      return 'INTERVAL YEAR TO MONTH';
    case 'INTERVAL_DAY_TIME':
      return 'INTERVAL DAY TO SECOND';
    case 'ARRAY':
      return `ARRAY<${t.elementType?.display ?? '?'}>`;
    case 'MULTISET':
      return `MULTISET<${t.elementType?.display ?? '?'}>`;
    case 'MAP':
      return `MAP<${t.keyType?.display ?? '?'}, ${t.valueType?.display ?? '?'}>`;
    case 'ROW':
      return `ROW<${(t.fields ?? []).map((f) => `\`${f.name}\` ${f.type.display}`).join(', ')}>`;
    default:
      return t.root;
  }
}

export function makeDataType(t: FlinkDataTypeInput): FlinkDataType {
  const display = renderBody(t) + (t.nullable ? '' : ' NOT NULL');
  return { ...t, display };
}

/** Fallback for unknown or missing type information. */
export function unknownType(): FlinkDataType {
  return makeDataType({ root: 'UNKNOWN', nullable: true });
}

/** Short type label for compact headers (without parameters), e.g. DECIMAL, TIMESTAMP. */
export function shortTypeLabel(t: FlinkDataType): string {
  return t.display.replace(/\s+NOT NULL$/, '').replace(/[(<].*$/, '');
}
