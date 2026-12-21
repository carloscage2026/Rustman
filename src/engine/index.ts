export {
  buildEnvVariableMap,
  buildLayeredVariableMap,
  buildVariableMap,
  findUnresolvedVariables,
  interpolateDraft,
  interpolateString,
  isDynamicVariable,
  resolveDynamicVariable,
} from "./variables";
export type { VariableScopeLayers } from "./variables";
export {
  applyQueryParamsToUrl,
  appendQueryParamToUrl,
  normalizeRequestUrl,
  normalizeWebSocketUrl,
  parseQueryParamsFromUrl,
  applyPathVariables,
  extractPathVariableNames,
  syncPathVariables,
} from "./url";
export {
  ASSERTION_OPERATORS,
  ASSERTION_SOURCES,
  EXTRACTOR_SOURCES,
  VARIABLE_WRITE_SCOPES,
  describeAssertion,
  detectNativeChecks,
  evaluateChecks,
  normalizeJsonPath,
  operatorTakesExpected,
  sourceNeedsTarget,
} from "./checks";
export type { AssertionOutcome, ChecksEvaluator, ExtractionOutcome } from "./checks";
export {
  formatBodyPretty,
  formatByteSize,
  formatDuration,
  formatJsonPretty,
  formatXmlPretty,
  mergeCookieHeaderValue,
  minifyJson,
  parseCookieHeaderString,
  parseSetCookieHeaders,
  serializeCookiesToHeader,
  tokenizeJson,
  tokenizeXml,
  upsertCookieRows,
} from "./format";
export type { XmlToken, XmlTokenKind } from "./format";
export {
  DEFAULT_MAX_SEARCH_MATCHES,
  applySearchHighlights,
  buildJsonDocument,
  buildStructuredDocument,
  buildXmlDocument,
  collectAncestorFoldIds,
  computeVisibleLines,
  searchStructuredDocument,
  tokenizeLineWithHighlights,
} from "./structuredBody";
export type {
  BodySearchMatch,
  BodySearchResult,
  MatchHighlightState,
  StructuredDocument,
  StructuredLanguage,
  StructuredLine,
  SyntaxSpan,
  SyntaxSpanKind,
  VisibleStructuredRow,
  XmlLineKind,
} from "./structuredBody";
export { generateCurlCommand, parseCurlCommand } from "./curl";
export { executeHttpRequest } from "./http";
export { encodeBase64Utf8 } from "./auth";
export type {
  ExecuteHttpOptions,
  ExecuteHttpResult,
  SentRequestSnapshot,
} from "./http";
export {
  FORBIDDEN_WS_HANDSHAKE_HEADERS,
  MAX_WS_CLOSE_REASON_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  WebSocketSession,
  appendJarCookies,
  bytesToBase64,
  bytesToHex,
  decodeBase64Bytes,
  decodeBinaryUtf8Preview,
  encodeWebSocketPayload,
  openWebSocketSession,
  parseHexBytes,
  prepareWebSocketHandshake,
  sanitizeWsCloseCode,
  truncateWsCloseReason,
  utf8ByteLength,
  validateWebSocketUrl,
} from "./websocket";
export type {
  EncodedWebSocketPayload,
  OpenWebSocketSessionOptions,
  PreparedWebSocketHandshake,
  WebSocketConnectFn,
  WebSocketConnectionLike,
  WebSocketSessionCallbacks,
} from "./websocket";
export { AssertionError, createExpect, createResponseToAssertion } from "./expect";
export type { ChaiAssertion, ExpectFunction } from "./expect";
export { CryptoJS, WordArray, enc } from "./cryptoShim";
export {
  POST_RESPONSE_SNIPPETS,
  PRE_REQUEST_SNIPPETS,
  getSnippetsForPhase,
} from "./snippets";
export type { ScriptSnippet } from "./snippets";
export {
  applyScopeMutations,
  executeRequestWithScripts,
  formatScriptSourceLabel,
  hasScopeMutations,
} from "./scriptRunner";
export type {
  ExecuteWithScriptsOptions,
  ExecuteWithScriptsResult,
  ExecutionControl,
  ScopeMutations,
  ScriptChainEntry,
  ScriptExecutionInfo,
  VariableMutationsBundle,
} from "./scriptRunner";
export {
  findFolderAncestorPath,
  findRequestLocationInCollection,
  flattenRunOrder,
  hasFolderId,
  resolveRequestScopeChain,
} from "./collectionTree";
export type {
  RequestLocation,
  ResolvedScopeChain,
  RunOrderEntry,
} from "./collectionTree";
export {
  applyMutationsToContext,
  buildScriptChains,
  createExecutionContext,
  prepareRequestExecution,
} from "./requestExecution";
export type {
  PreparedExecutionOptions,
  PreparedRequestExecution,
  RequestExecutionContext,
  RequestExecutionLink,
} from "./requestExecution";
export { detectBodyLanguage } from "./bodyLanguage";
export type { BodyLanguage } from "./bodyLanguage";
export {
  AUTH_TYPE_OPTIONS,
  AuthError,
  DYNAMIC_AUTH_TYPES,
  applyAuth,
  applySimpleAuth,
  detectNativeAuthSigner,
  dynamicAuthSpec,
  resolveEffectiveAuth,
  signUpFront,
} from "./auth";
export type { AppliedAuth, AuthRuntime, AuthSignerBridge, AuthSource, DynamicAuthSpec } from "./auth";
export { createNativeFetch, isNativeFetch, serializeRequestBody, systemFetch } from "./transport";
export type { NativeFetchOptions, NativeHttpBridge } from "./transport";
