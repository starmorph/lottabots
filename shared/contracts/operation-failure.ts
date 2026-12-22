import { isRecord, isInteger } from './validation.ts';

export type OperationFailureDetails = {
  key: string;
  stage: 'execution' | 'receipt';
  kind: 'network' | 'timeout' | 'http' | 'invalid_response' | 'internal';
  httpStatus?: number;
};

/** No free-form error, tool input, credential, or provider response crosses this boundary. */
export function operationFailureDetails(value: unknown): OperationFailureDetails | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !['key', 'stage', 'kind', 'httpStatus'].includes(key)) ||
    typeof value.key !== 'string' ||
    !/^(model|tool|observation|attachment):\d{1,3}(?::\d{1,3})?$/.test(value.key) ||
    (value.stage !== 'execution' && value.stage !== 'receipt') ||
    (value.httpStatus !== undefined &&
      (!isInteger(value.httpStatus) || value.httpStatus < 100 || value.httpStatus > 599))
  )
    return undefined;
  const kind = value.kind;
  if (
    kind !== 'network' &&
    kind !== 'timeout' &&
    kind !== 'http' &&
    kind !== 'invalid_response' &&
    kind !== 'internal'
  )
    return undefined;
  return {
    key: value.key,
    stage: value.stage,
    kind,
    ...(value.httpStatus === undefined ? {} : { httpStatus: value.httpStatus }),
  };
}
