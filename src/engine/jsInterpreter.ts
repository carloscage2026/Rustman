/**
 * Zero-dependency, sandboxed, generator-driven ECMAScript interpreter for NSH.
 *
 * Why this exists:
 * NSH's production and headless test runtimes disable `eval`, `Function`, and
 * `AsyncFunction` ("nsh runs no code from strings"). Executing Postman scripts
 * through a small AST interpreter ensures scripts run identically in dev,
 * headless `nsh test`, release bytecode (`nsh build --release`), and packaged
 * macOS/Windows apps — while enforcing strict capability-based sandboxing and a
 * synchronous step budget (stopping even `while (true) {}` cleanly).
 *
 * Single-source sync + async execution:
 * Every AST evaluator is a JS generator (`function*`).
 * - Regular functions run through `driveSync`, returning plain values (so
 *   `arr.map(x => x * 2)` returns an array and `expect(fn).to.throw()` throws
 *   synchronously, and returning a `Promise` returns the Promise untouched).
 * - Async functions and top-level scripts run through `driveAsync`, suspending
 *   only when an `AwaitExpression` yields `{ [AWAIT_TAG]: expr }`.
 */

// ---------------------------------------------------------------------------
// Internal Control Flow & Signals
// ---------------------------------------------------------------------------

const AWAIT_TAG = Symbol("await");
const RETURN_TAG = Symbol("return");
const BREAK_TAG = Symbol("break");
const CONTINUE_TAG = Symbol("continue");

interface AwaitRequest {
  [AWAIT_TAG]: unknown;
}

interface FlowSignal {
  tag: typeof RETURN_TAG | typeof BREAK_TAG | typeof CONTINUE_TAG;
  value?: unknown;
}

function isAwaitRequest(val: unknown): val is AwaitRequest {
  return typeof val === "object" && val !== null && AWAIT_TAG in val;
}

function isFlowSignal(val: unknown): val is FlowSignal {
  if (typeof val !== "object" || val === null || !("tag" in val)) return false;
  const tag = (val as { tag?: unknown }).tag;
  return tag === RETURN_TAG || tag === BREAK_TAG || tag === CONTINUE_TAG;
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type TokenType =
  | "num"
  | "str"
  | "id"
  | "kw"
  | "punct"
  | "regex"
  | "tmpl_head"
  | "tmpl_mid"
  | "tmpl_tail"
  | "tmpl_nosub"
  | "eof";

interface Token {
  type: TokenType;
  value: string;
  flags?: string;
  line: number;
  col: number;
}

const KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "in",
  "instanceof",
  "let",
  "new",
  "null",
  "of",
  "return",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "await",
  "in",
  "instanceof",
  "new",
  "of",
  "else",
  "do",
]);

const REGEX_PREV_PUNCTS = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "&=",
  "|=",
  "^=",
  "<<=",
  ">>=",
  ">>>=",
  "==",
  "!=",
  "===",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "&&",
  "||",
  "??",
  "!",
  "~",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "=>",
  "...",
]);

const MULTI_PUNCTS = [
  ">>>=",
  "===",
  "!==",
  ">>>",
  "<<=",
  ">>=",
  "**=",
  "&&=",
  "||=",
  "??=",
  "...",
  "==",
  "!=",
  "<=",
  ">=",
  "<<",
  ">>",
  "**",
  "&&",
  "||",
  "??",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "=>",
  "?.",
];

function isIdStart(ch: string): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 || // _
    c === 36 || // $
    c > 127
  );
}

function isIdPart(ch: string): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return isIdStart(ch) || (c >= 48 && c <= 57);
}

function isDigit(ch: string): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

class SyntaxErrorAt extends Error {
  constructor(message: string, line: number, col: number) {
    super(`SyntaxError: ${message} (at ${line}:${col})`);
    this.name = "SyntaxError";
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const len = source.length;
  // Track brace depth for template literal `${ ... }` expressions
  const templateBraceStack: number[] = [];

  function peek(offset = 0): string {
    return source[i + offset] ?? "";
  }

  function advance(): string {
    const ch = source[i++] ?? "";
    if (ch === "\n") {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    return ch;
  }

  function canStartRegex(): boolean {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.type === "kw") return REGEX_PREV_KEYWORDS.has(prev.value);
    if (prev.type === "punct") return REGEX_PREV_PUNCTS.has(prev.value);
    if (prev.type === "tmpl_head" || prev.type === "tmpl_mid") return true;
    return false;
  }

  function readEscape(): string {
    const startLine = line;
    const startCol = col;
    const esc = advance();
    switch (esc) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "0":
        return "\0";
      case "\\":
        return "\\";
      case "'":
        return "'";
      case '"':
        return '"';
      case "`":
        return "`";
      case "$":
        return "$";
      case "\n":
        return "";
      case "\r":
        if (peek() === "\n") advance();
        return "";
      case "x": {
        const hex = source.slice(i, i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new SyntaxErrorAt("Invalid hex escape", startLine, startCol);
        }
        advance();
        advance();
        return String.fromCharCode(parseInt(hex, 16));
      }
      case "u": {
        if (peek() === "{") {
          advance();
          let hex = "";
          while (i < len && peek() !== "}") hex += advance();
          if (peek() !== "}") {
            throw new SyntaxErrorAt("Unterminated unicode escape", startLine, startCol);
          }
          advance();
          return String.fromCodePoint(parseInt(hex, 16));
        }
        const hex = source.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new SyntaxErrorAt("Invalid unicode escape", startLine, startCol);
        }
        for (let k = 0; k < 4; k++) advance();
        return String.fromCharCode(parseInt(hex, 16));
      }
      default:
        return esc;
    }
  }

  function readTemplateChunk(isHead: boolean): void {
    const startLine = line;
    const startCol = col;
    let value = "";
    while (i < len) {
      const ch = peek();
      if (ch === "`") {
        advance();
        tokens.push({
          type: isHead ? "tmpl_nosub" : "tmpl_tail",
          value,
          line: startLine,
          col: startCol,
        });
        return;
      }
      if (ch === "$" && peek(1) === "{") {
        advance();
        advance();
        tokens.push({
          type: isHead ? "tmpl_head" : "tmpl_mid",
          value,
          line: startLine,
          col: startCol,
        });
        templateBraceStack.push(0);
        return;
      }
      if (ch === "\\") {
        advance();
        value += readEscape();
      } else {
        value += advance();
      }
    }
    throw new SyntaxErrorAt("Unterminated template literal", startLine, startCol);
  }

  while (i < len) {
    const ch = peek();

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\v" || ch === "\f" || ch === "\ufeff") {
      advance();
      continue;
    }

    // Comments
    if (ch === "/" && peek(1) === "/") {
      while (i < len && peek() !== "\n") advance();
      continue;
    }
    if (ch === "/" && peek(1) === "*") {
      const sLine = line;
      const sCol = col;
      advance();
      advance();
      let closed = false;
      while (i < len) {
        if (peek() === "*" && peek(1) === "/") {
          advance();
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        throw new SyntaxErrorAt("Unterminated block comment", sLine, sCol);
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Template literal head
    if (ch === "`") {
      advance();
      readTemplateChunk(true);
      continue;
    }

    // Brace tracking for template literal interpolation
    if (ch === "{" && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      advance();
      tokens.push({ type: "punct", value: "{", line: startLine, col: startCol });
      continue;
    }
    if (ch === "}" && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        advance();
        readTemplateChunk(false);
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] -= 1;
      advance();
      tokens.push({ type: "punct", value: "}", line: startLine, col: startCol });
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const quote = advance();
      let value = "";
      let closed = false;
      while (i < len) {
        const c = peek();
        if (c === quote) {
          advance();
          closed = true;
          break;
        }
        if (c === "\n" || c === "\r") {
          throw new SyntaxErrorAt("Unterminated string literal", startLine, startCol);
        }
        if (c === "\\") {
          advance();
          value += readEscape();
        } else {
          value += advance();
        }
      }
      if (!closed) {
        throw new SyntaxErrorAt("Unterminated string literal", startLine, startCol);
      }
      tokens.push({ type: "str", value, line: startLine, col: startCol });
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex()) {
      advance();
      let pattern = "";
      let inClass = false;
      let closed = false;
      while (i < len) {
        const c = peek();
        if (c === "\n" || c === "\r") break;
        if (c === "\\") {
          pattern += advance();
          if (i < len) pattern += advance();
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          advance();
          closed = true;
          break;
        }
        pattern += advance();
      }
      if (!closed) {
        throw new SyntaxErrorAt("Unterminated regular expression", startLine, startCol);
      }
      let flags = "";
      while (i < len && isIdPart(peek())) {
        flags += advance();
      }
      tokens.push({
        type: "regex",
        value: pattern,
        flags,
        line: startLine,
        col: startCol,
      });
      continue;
    }

    // Numeric literal
    if (isDigit(ch) || (ch === "." && isDigit(peek(1)))) {
      let raw = "";
      if (ch === "0" && (peek(1) === "x" || peek(1) === "X")) {
        raw += advance() + advance();
        while (i < len && /[0-9a-fA-F_]/.test(peek())) raw += advance();
      } else if (ch === "0" && (peek(1) === "b" || peek(1) === "B")) {
        raw += advance() + advance();
        while (i < len && /[01_]/.test(peek())) raw += advance();
      } else if (ch === "0" && (peek(1) === "o" || peek(1) === "O")) {
        raw += advance() + advance();
        while (i < len && /[0-7_]/.test(peek())) raw += advance();
      } else {
        while (i < len && (isDigit(peek()) || peek() === "_")) raw += advance();
        if (peek() === "." && peek(1) !== ".") {
          raw += advance();
          while (i < len && (isDigit(peek()) || peek() === "_")) raw += advance();
        }
        if (peek() === "e" || peek() === "E") {
          raw += advance();
          if (peek() === "+" || peek() === "-") raw += advance();
          while (i < len && (isDigit(peek()) || peek() === "_")) raw += advance();
        }
      }
      tokens.push({
        type: "num",
        value: raw.replace(/_/g, ""),
        line: startLine,
        col: startCol,
      });
      continue;
    }

    // Identifier or Keyword
    if (isIdStart(ch)) {
      let word = "";
      while (i < len && isIdPart(peek())) word += advance();
      tokens.push({
        type: KEYWORDS.has(word) ? "kw" : "id",
        value: word,
        line: startLine,
        col: startCol,
      });
      continue;
    }

    // Multi-char punctuator
    let matchedPunct = "";
    for (const p of MULTI_PUNCTS) {
      if (source.startsWith(p, i)) {
        // Avoid treating `?.` followed by a digit as optional chaining (`a?.1:2`)
        if (p === "?." && isDigit(peek(2))) continue;
        matchedPunct = p;
        break;
      }
    }
    if (matchedPunct) {
      for (let k = 0; k < matchedPunct.length; k++) advance();
      tokens.push({ type: "punct", value: matchedPunct, line: startLine, col: startCol });
      continue;
    }

    // Single-char punctuator
    const single = advance();
    if ("()[]{}.,;:?+-*/%&|^~!<>=#".includes(single)) {
      tokens.push({ type: "punct", value: single, line: startLine, col: startCol });
      continue;
    }

    throw new SyntaxErrorAt(`Unexpected character ${JSON.stringify(single)}`, startLine, startCol);
  }

  tokens.push({ type: "eof", value: "", line, col });
  return tokens;
}

// ---------------------------------------------------------------------------
// AST Nodes
// ---------------------------------------------------------------------------

type Pattern =
  | { type: "IdPat"; name: string }
  | { type: "DefaultPat"; left: Pattern; right: Expr }
  | { type: "ArrayPat"; elements: (Pattern | null)[]; rest: Pattern | null }
  | {
      type: "ObjectPat";
      props: { key: Expr | string; value: Pattern; computed: boolean }[];
      rest: Pattern | null;
    };

type Stmt =
  | { type: "Block"; body: Stmt[] }
  | { type: "Empty" }
  | { type: "ExprStmt"; expr: Expr }
  | { type: "VarDecl"; kind: "var" | "let" | "const"; decls: { id: Pattern; init: Expr | null }[] }
  | { type: "FnDecl"; name: string; params: Pattern[]; body: Stmt[]; isAsync: boolean }
  | { type: "If"; test: Expr; consequent: Stmt; alternate: Stmt | null }
  | { type: "While"; test: Expr; body: Stmt }
  | { type: "DoWhile"; body: Stmt; test: Expr }
  | { type: "For"; init: Stmt | Expr | null; test: Expr | null; update: Expr | null; body: Stmt }
  | { type: "ForIn"; left: Stmt | Expr; right: Expr; body: Stmt }
  | { type: "ForOf"; left: Stmt | Expr; right: Expr; body: Stmt }
  | { type: "Switch"; disc: Expr; cases: { test: Expr | null; body: Stmt[] }[] }
  | { type: "Try"; block: Stmt[]; catchParam: Pattern | null; catchBody: Stmt[] | null; finalizer: Stmt[] | null }
  | { type: "Throw"; arg: Expr }
  | { type: "Return"; arg: Expr | null }
  | { type: "Break" }
  | { type: "Continue" };

type Expr =
  | { type: "Literal"; value: unknown }
  | { type: "Regex"; pattern: string; flags: string }
  | { type: "Id"; name: string }
  | { type: "This" }
  | { type: "Template"; quasis: string[]; exprs: Expr[] }
  | { type: "Array"; elements: ({ spread: boolean; expr: Expr } | null)[] }
  | {
      type: "Object";
      props: (
        | { kind: "spread"; expr: Expr }
        | { kind: "init"; key: Expr | string; computed: boolean; value: Expr }
        | { kind: "get" | "set"; key: Expr | string; computed: boolean; fn: Expr }
      )[];
    }
  | { type: "FnExpr"; name: string | null; params: Pattern[]; body: Stmt[]; isAsync: boolean }
  | { type: "Arrow"; params: Pattern[]; body: Stmt[] | Expr; isAsync: boolean }
  | { type: "Unary"; op: string; arg: Expr }
  | { type: "Await"; arg: Expr }
  | { type: "Update"; op: "++" | "--"; arg: Expr; prefix: boolean }
  | { type: "Binary"; op: string; left: Expr; right: Expr }
  | { type: "Logical"; op: "&&" | "||" | "??"; left: Expr; right: Expr }
  | { type: "Cond"; test: Expr; consequent: Expr; alternate: Expr }
  | { type: "Assign"; op: string; left: Expr | Pattern; right: Expr }
  | { type: "Sequence"; exprs: Expr[] }
  | { type: "Member"; obj: Expr; prop: Expr | string; computed: boolean; optional: boolean }
  | { type: "Call"; callee: Expr; args: { spread: boolean; expr: Expr }[]; optional: boolean }
  | { type: "New"; callee: Expr; args: { spread: boolean; expr: Expr }[] }
  /** A member/call chain with at least one `?.`: a short-circuited link makes the whole chain `undefined`. */
  | { type: "OptChain"; expr: Expr };

// ---------------------------------------------------------------------------
// Recursive-Descent Parser
// ---------------------------------------------------------------------------

class Parser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(source: string) {
    this.tokens = tokenize(source);
  }

  private peek(offset = 0): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1];
  }

  private advance(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  private matchPunct(p: string): boolean {
    const t = this.peek();
    if (t.type === "punct" && t.value === p) {
      this.advance();
      return true;
    }
    return false;
  }

  private matchKw(kw: string): boolean {
    const t = this.peek();
    if (t.type === "kw" && t.value === kw) {
      this.advance();
      return true;
    }
    return false;
  }

  private expectPunct(p: string): Token {
    const t = this.peek();
    if (t.type === "punct" && t.value === p) return this.advance();
    throw new SyntaxErrorAt(`Expected "${p}", got ${JSON.stringify(t.value || t.type)}`, t.line, t.col);
  }

  private expectKw(kw: string): Token {
    const t = this.peek();
    if (t.type === "kw" && t.value === kw) return this.advance();
    throw new SyntaxErrorAt(`Expected "${kw}", got ${JSON.stringify(t.value || t.type)}`, t.line, t.col);
  }

  private isPunct(p: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === "punct" && t.value === p;
  }

  private isKw(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === "kw" && t.value === kw;
  }

  private consumeSemicolon(): void {
    if (this.isPunct(";")) {
      this.advance();
      return;
    }
    const prev = this.tokens[this.pos - 1];
    const next = this.peek();
    if (next.type === "eof" || this.isPunct("}") || (prev && next.line > prev.line)) {
      return;
    }
    // Be slightly forgiving only on ASI rules above
    throw new SyntaxErrorAt(`Expected ";", got ${JSON.stringify(next.value || next.type)}`, next.line, next.col);
  }

  parseProgram(): Stmt[] {
    const body: Stmt[] = [];
    while (this.peek().type !== "eof") {
      body.push(this.parseStatement());
    }
    return body;
  }

  private parseBlock(): Stmt[] {
    this.expectPunct("{");
    const body: Stmt[] = [];
    while (!this.isPunct("}") && this.peek().type !== "eof") {
      body.push(this.parseStatement());
    }
    this.expectPunct("}");
    return body;
  }

  private parseStatement(): Stmt {
    const t = this.peek();
    if (t.type === "punct" && t.value === ";") {
      this.advance();
      return { type: "Empty" };
    }
    if (t.type === "punct" && t.value === "{") {
      return { type: "Block", body: this.parseBlock() };
    }
    if (t.type === "kw") {
      switch (t.value) {
        case "var":
        case "let":
        case "const":
          return this.parseVarDecl(true);
        case "function":
          return this.parseFnDecl(false);
        case "async":
          if (this.isKw("function", 1) && this.peek(1).line === t.line) {
            this.advance();
            return this.parseFnDecl(true);
          }
          break;
        case "if":
          return this.parseIf();
        case "while":
          return this.parseWhile();
        case "do":
          return this.parseDoWhile();
        case "for":
          return this.parseFor();
        case "switch":
          return this.parseSwitch();
        case "try":
          return this.parseTry();
        case "throw": {
          this.advance();
          const arg = this.parseExpression();
          this.consumeSemicolon();
          return { type: "Throw", arg };
        }
        case "return": {
          this.advance();
          let arg: Expr | null = null;
          const next = this.peek();
          if (
            next.type !== "eof" &&
            !this.isPunct(";") &&
            !this.isPunct("}") &&
            next.line === t.line
          ) {
            arg = this.parseExpression();
          }
          this.consumeSemicolon();
          return { type: "Return", arg };
        }
        case "break":
          this.advance();
          this.consumeSemicolon();
          return { type: "Break" };
        case "continue":
          this.advance();
          this.consumeSemicolon();
          return { type: "Continue" };
        default:
          break;
      }
    }

    const expr = this.parseExpression();
    this.consumeSemicolon();
    return { type: "ExprStmt", expr };
  }

  private parseVarDecl(withSemi: boolean): Stmt {
    const kind = this.advance().value as "var" | "let" | "const";
    const decls: { id: Pattern; init: Expr | null }[] = [];
    do {
      const id = this.parsePattern(false);
      let init: Expr | null = null;
      if (this.matchPunct("=")) {
        init = this.parseAssignment();
      }
      decls.push({ id, init });
    } while (this.matchPunct(","));
    if (withSemi) this.consumeSemicolon();
    return { type: "VarDecl", kind, decls };
  }

  private parseFnDecl(isAsync: boolean): Stmt {
    this.expectKw("function");
    const nameTok = this.peek();
    if (nameTok.type !== "id") {
      throw new SyntaxErrorAt("Expected function name", nameTok.line, nameTok.col);
    }
    this.advance();
    const params = this.parseParams();
    const body = this.parseBlock();
    return { type: "FnDecl", name: nameTok.value, params, body, isAsync };
  }

  private parseParams(): Pattern[] {
    this.expectPunct("(");
    const params: Pattern[] = [];
    while (!this.isPunct(")") && this.peek().type !== "eof") {
      if (this.matchPunct("...")) {
        const rest = this.parsePattern(false);
        params.push({ type: "IdPat", name: `__rest:${rest.type === "IdPat" ? rest.name : ""}` });
        if (rest.type !== "IdPat") {
          throw new SyntaxErrorAt("Only identifier rest parameters supported", this.peek().line, this.peek().col);
        }
        break;
      }
      params.push(this.parsePattern(true));
      if (!this.matchPunct(",")) break;
    }
    this.expectPunct(")");
    return params;
  }

  private parsePattern(allowDefault: boolean): Pattern {
    let pat: Pattern;
    if (this.isPunct("[")) {
      this.advance();
      const elements: (Pattern | null)[] = [];
      let rest: Pattern | null = null;
      while (!this.isPunct("]") && this.peek().type !== "eof") {
        if (this.matchPunct(",")) {
          elements.push(null);
          continue;
        }
        if (this.matchPunct("...")) {
          rest = this.parsePattern(false);
          break;
        }
        elements.push(this.parsePattern(true));
        if (!this.matchPunct(",")) break;
      }
      this.expectPunct("]");
      pat = { type: "ArrayPat", elements, rest };
    } else if (this.isPunct("{")) {
      this.advance();
      const props: { key: Expr | string; value: Pattern; computed: boolean }[] = [];
      let rest: Pattern | null = null;
      while (!this.isPunct("}") && this.peek().type !== "eof") {
        if (this.matchPunct("...")) {
          rest = this.parsePattern(false);
          break;
        }
        let computed = false;
        let key: Expr | string;
        if (this.matchPunct("[")) {
          computed = true;
          key = this.parseAssignment();
          this.expectPunct("]");
        } else {
          const kt = this.advance();
          if (kt.type !== "id" && kt.type !== "kw" && kt.type !== "str" && kt.type !== "num") {
            throw new SyntaxErrorAt("Invalid destructuring key", kt.line, kt.col);
          }
          key = kt.value;
        }
        let value: Pattern;
        if (this.matchPunct(":")) {
          value = this.parsePattern(true);
        } else {
          if (typeof key !== "string") {
            throw new SyntaxErrorAt("Shorthand property requires identifier", this.peek().line, this.peek().col);
          }
          value = { type: "IdPat", name: key };
          if (this.matchPunct("=")) {
            value = { type: "DefaultPat", left: value, right: this.parseAssignment() };
          }
        }
        props.push({ key, value, computed });
        if (!this.matchPunct(",")) break;
      }
      this.expectPunct("}");
      pat = { type: "ObjectPat", props, rest };
    } else {
      const t = this.peek();
      if (t.type !== "id") {
        throw new SyntaxErrorAt(`Expected identifier, got ${JSON.stringify(t.value || t.type)}`, t.line, t.col);
      }
      this.advance();
      pat = { type: "IdPat", name: t.value };
    }

    if (allowDefault && this.matchPunct("=")) {
      return { type: "DefaultPat", left: pat, right: this.parseAssignment() };
    }
    return pat;
  }

  private parseIf(): Stmt {
    this.expectKw("if");
    this.expectPunct("(");
    const test = this.parseExpression();
    this.expectPunct(")");
    const consequent = this.parseStatement();
    const alternate = this.matchKw("else") ? this.parseStatement() : null;
    return { type: "If", test, consequent, alternate };
  }

  private parseWhile(): Stmt {
    this.expectKw("while");
    this.expectPunct("(");
    const test = this.parseExpression();
    this.expectPunct(")");
    const body = this.parseStatement();
    return { type: "While", test, body };
  }

  private parseDoWhile(): Stmt {
    this.expectKw("do");
    const body = this.parseStatement();
    this.expectKw("while");
    this.expectPunct("(");
    const test = this.parseExpression();
    this.expectPunct(")");
    if (this.isPunct(";")) this.advance();
    return { type: "DoWhile", body, test };
  }

  private parseFor(): Stmt {
    this.expectKw("for");
    this.expectPunct("(");
    if (this.matchPunct(";")) {
      const test = this.isPunct(";") ? null : this.parseExpression();
      this.expectPunct(";");
      const update = this.isPunct(")") ? null : this.parseExpression();
      this.expectPunct(")");
      return { type: "For", init: null, test, update, body: this.parseStatement() };
    }

    let init: Stmt | Expr;
    if (this.isKw("var") || this.isKw("let") || this.isKw("const")) {
      init = this.parseVarDecl(false);
    } else {
      init = this.parseExpression();
    }

    if (this.matchKw("in")) {
      const right = this.parseExpression();
      this.expectPunct(")");
      return { type: "ForIn", left: init, right, body: this.parseStatement() };
    }
    if (this.matchKw("of")) {
      const right = this.parseAssignment();
      this.expectPunct(")");
      return { type: "ForOf", left: init, right, body: this.parseStatement() };
    }

    this.expectPunct(";");
    const test = this.isPunct(";") ? null : this.parseExpression();
    this.expectPunct(";");
    const update = this.isPunct(")") ? null : this.parseExpression();
    this.expectPunct(")");
    return { type: "For", init, test, update, body: this.parseStatement() };
  }

  private parseSwitch(): Stmt {
    this.expectKw("switch");
    this.expectPunct("(");
    const disc = this.parseExpression();
    this.expectPunct(")");
    this.expectPunct("{");
    const cases: { test: Expr | null; body: Stmt[] }[] = [];
    while (!this.isPunct("}") && this.peek().type !== "eof") {
      let test: Expr | null = null;
      if (this.matchKw("case")) {
        test = this.parseExpression();
        this.expectPunct(":");
      } else if (this.matchKw("default")) {
        this.expectPunct(":");
      } else {
        throw new SyntaxErrorAt("Expected case or default", this.peek().line, this.peek().col);
      }
      const body: Stmt[] = [];
      while (!this.isKw("case") && !this.isKw("default") && !this.isPunct("}") && this.peek().type !== "eof") {
        body.push(this.parseStatement());
      }
      cases.push({ test, body });
    }
    this.expectPunct("}");
    return { type: "Switch", disc, cases };
  }

  private parseTry(): Stmt {
    this.expectKw("try");
    const block = this.parseBlock();
    let catchParam: Pattern | null = null;
    let catchBody: Stmt[] | null = null;
    let finalizer: Stmt[] | null = null;

    if (this.matchKw("catch")) {
      if (this.matchPunct("(")) {
        catchParam = this.parsePattern(false);
        this.expectPunct(")");
      }
      catchBody = this.parseBlock();
    }
    if (this.matchKw("finally")) {
      finalizer = this.parseBlock();
    }
    if (!catchBody && !finalizer) {
      throw new SyntaxErrorAt("Missing catch or finally after try", this.peek().line, this.peek().col);
    }
    return { type: "Try", block, catchParam, catchBody, finalizer };
  }

  private parseExpression(): Expr {
    const first = this.parseAssignment();
    if (!this.isPunct(",")) return first;
    const exprs = [first];
    while (this.matchPunct(",")) {
      exprs.push(this.parseAssignment());
    }
    return { type: "Sequence", exprs };
  }

  private tryParseArrow(): Expr | null {
    const savePos = this.pos;
    try {
      let isAsync = false;
      if (this.matchKw("async")) {
        isAsync = true;
      }
      let params: Pattern[] = [];
      if (this.peek().type === "id") {
        params = [{ type: "IdPat", name: this.advance().value }];
      } else if (this.isPunct("(")) {
        params = this.parseParams();
      } else {
        this.pos = savePos;
        return null;
      }
      if (!this.matchPunct("=>")) {
        this.pos = savePos;
        return null;
      }
      const body = this.isPunct("{") ? this.parseBlock() : this.parseAssignment();
      return { type: "Arrow", params, body, isAsync };
    } catch {
      this.pos = savePos;
      return null;
    }
  }

  private parseAssignment(): Expr {
    if (
      this.peek().type === "id" &&
      this.isPunct("=>", 1)
    ) {
      const arrow = this.tryParseArrow();
      if (arrow) return arrow;
    }
    if (
      (this.isKw("async") && (this.isPunct("(", 1) || this.peek(1).type === "id")) ||
      this.isPunct("(")
    ) {
      const arrow = this.tryParseArrow();
      if (arrow) return arrow;
    }

    const left = this.parseConditional();
    const t = this.peek();
    if (
      t.type === "punct" &&
      (t.value === "=" ||
        t.value === "+=" ||
        t.value === "-=" ||
        t.value === "*=" ||
        t.value === "/=" ||
        t.value === "%=" ||
        t.value === "**=" ||
        t.value === "&&=" ||
        t.value === "||=" ||
        t.value === "??=" ||
        t.value === "&=" ||
        t.value === "|=" ||
        t.value === "^=" ||
        t.value === "<<=" ||
        t.value === ">>=" ||
        t.value === ">>>=")
    ) {
      const op = this.advance().value;
      const right = this.parseAssignment();
      return { type: "Assign", op, left, right };
    }
    return left;
  }

  private parseConditional(): Expr {
    const test = this.parseNullish();
    if (!this.matchPunct("?")) return test;
    const consequent = this.parseAssignment();
    this.expectPunct(":");
    const alternate = this.parseAssignment();
    return { type: "Cond", test, consequent, alternate };
  }

  private parseNullish(): Expr {
    let left = this.parseOr();
    while (this.matchPunct("??")) {
      left = { type: "Logical", op: "??", left, right: this.parseOr() };
    }
    return left;
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.matchPunct("||")) {
      left = { type: "Logical", op: "||", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseBitOr();
    while (this.matchPunct("&&")) {
      left = { type: "Logical", op: "&&", left, right: this.parseBitOr() };
    }
    return left;
  }

  private parseBitOr(): Expr {
    let left = this.parseBitXor();
    while (this.matchPunct("|")) {
      left = { type: "Binary", op: "|", left, right: this.parseBitXor() };
    }
    return left;
  }

  private parseBitXor(): Expr {
    let left = this.parseBitAnd();
    while (this.matchPunct("^")) {
      left = { type: "Binary", op: "^", left, right: this.parseBitAnd() };
    }
    return left;
  }

  private parseBitAnd(): Expr {
    let left = this.parseEquality();
    while (this.matchPunct("&")) {
      left = { type: "Binary", op: "&", left, right: this.parseEquality() };
    }
    return left;
  }

  private parseEquality(): Expr {
    let left = this.parseRelational();
    while (true) {
      const t = this.peek();
      if (t.type === "punct" && (t.value === "==" || t.value === "!=" || t.value === "===" || t.value === "!==")) {
        this.advance();
        left = { type: "Binary", op: t.value, left, right: this.parseRelational() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseRelational(): Expr {
    let left = this.parseShift();
    while (true) {
      const t = this.peek();
      if (
        (t.type === "punct" && (t.value === "<" || t.value === "<=" || t.value === ">" || t.value === ">=")) ||
        (t.type === "kw" && (t.value === "in" || t.value === "instanceof"))
      ) {
        this.advance();
        left = { type: "Binary", op: t.value, left, right: this.parseShift() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseShift(): Expr {
    let left = this.parseAdditive();
    while (true) {
      const t = this.peek();
      if (t.type === "punct" && (t.value === "<<" || t.value === ">>" || t.value === ">>>")) {
        this.advance();
        left = { type: "Binary", op: t.value, left, right: this.parseAdditive() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (true) {
      const t = this.peek();
      if (t.type === "punct" && (t.value === "+" || t.value === "-")) {
        this.advance();
        left = { type: "Binary", op: t.value, left, right: this.parseMultiplicative() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseExponent();
    while (true) {
      const t = this.peek();
      if (t.type === "punct" && (t.value === "*" || t.value === "/" || t.value === "%")) {
        this.advance();
        left = { type: "Binary", op: t.value, left, right: this.parseExponent() };
      } else {
        break;
      }
    }
    return left;
  }

  private parseExponent(): Expr {
    const left = this.parseUnary();
    if (this.matchPunct("**")) {
      return { type: "Binary", op: "**", left, right: this.parseExponent() };
    }
    return left;
  }

  private parseUnary(): Expr {
    const t = this.peek();
    if (t.type === "kw" && t.value === "await") {
      this.advance();
      return { type: "Await", arg: this.parseUnary() };
    }
    if (t.type === "punct" && (t.value === "++" || t.value === "--")) {
      this.advance();
      return { type: "Update", op: t.value, arg: this.parseUnary(), prefix: true };
    }
    if (
      (t.type === "punct" && (t.value === "!" || t.value === "~" || t.value === "+" || t.value === "-")) ||
      (t.type === "kw" && (t.value === "typeof" || t.value === "void" || t.value === "delete"))
    ) {
      this.advance();
      return { type: "Unary", op: t.value, arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parseCallMember();
    const t = this.peek();
    if (
      (t.type === "punct" && (t.value === "++" || t.value === "--")) &&
      this.tokens[this.pos - 1]?.line === t.line
    ) {
      this.advance();
      expr = { type: "Update", op: t.value, arg: expr, prefix: false };
    }
    return expr;
  }

  private parseArgs(): { spread: boolean; expr: Expr }[] {
    this.expectPunct("(");
    const args: { spread: boolean; expr: Expr }[] = [];
    while (!this.isPunct(")") && this.peek().type !== "eof") {
      const spread = this.matchPunct("...");
      args.push({ spread, expr: this.parseAssignment() });
      if (!this.matchPunct(",")) break;
    }
    this.expectPunct(")");
    return args;
  }

  private parseCallMember(): Expr {
    let expr: Expr;
    if (this.matchKw("new")) {
      let callee = this.parsePrimary();
      while (true) {
        if (this.matchPunct(".")) {
          const propTok = this.advance();
          callee = { type: "Member", obj: callee, prop: propTok.value, computed: false, optional: false };
        } else if (this.matchPunct("[")) {
          const prop = this.parseExpression();
          this.expectPunct("]");
          callee = { type: "Member", obj: callee, prop, computed: true, optional: false };
        } else {
          break;
        }
      }
      const args = this.isPunct("(") ? this.parseArgs() : [];
      expr = { type: "New", callee, args };
    } else {
      expr = this.parsePrimary();
    }

    let sawOptional = false;
    while (true) {
      if (this.matchPunct("?.")) {
        sawOptional = true;
        if (this.isPunct("(")) {
          expr = { type: "Call", callee: expr, args: this.parseArgs(), optional: true };
        } else if (this.matchPunct("[")) {
          const prop = this.parseExpression();
          this.expectPunct("]");
          expr = { type: "Member", obj: expr, prop, computed: true, optional: true };
        } else {
          const propTok = this.advance();
          expr = { type: "Member", obj: expr, prop: propTok.value, computed: false, optional: true };
        }
      } else if (this.matchPunct(".")) {
        const propTok = this.advance();
        expr = { type: "Member", obj: expr, prop: propTok.value, computed: false, optional: false };
      } else if (this.matchPunct("[")) {
        const prop = this.parseExpression();
        this.expectPunct("]");
        expr = { type: "Member", obj: expr, prop, computed: true, optional: false };
      } else if (this.isPunct("(")) {
        expr = { type: "Call", callee: expr, args: this.parseArgs(), optional: false };
      } else {
        break;
      }
    }
    return sawOptional ? { type: "OptChain", expr } : expr;
  }

  private parsePrimary(): Expr {
    const t = this.peek();

    if (t.type === "num") {
      this.advance();
      return { type: "Literal", value: Number(t.value) };
    }
    if (t.type === "str") {
      this.advance();
      return { type: "Literal", value: t.value };
    }
    if (t.type === "regex") {
      this.advance();
      return { type: "Regex", pattern: t.value, flags: t.flags ?? "" };
    }
    if (t.type === "tmpl_nosub") {
      this.advance();
      return { type: "Literal", value: t.value };
    }
    if (t.type === "tmpl_head") {
      const quasis: string[] = [this.advance().value];
      const exprs: Expr[] = [];
      while (true) {
        exprs.push(this.parseExpression());
        const next = this.advance();
        quasis.push(next.value);
        if (next.type === "tmpl_tail") break;
        if (next.type !== "tmpl_mid") {
          throw new SyntaxErrorAt("Unterminated template literal", next.line, next.col);
        }
      }
      return { type: "Template", quasis, exprs };
    }
    if (t.type === "kw") {
      if (t.value === "true") {
        this.advance();
        return { type: "Literal", value: true };
      }
      if (t.value === "false") {
        this.advance();
        return { type: "Literal", value: false };
      }
      if (t.value === "null") {
        this.advance();
        return { type: "Literal", value: null };
      }
      if (t.value === "this") {
        this.advance();
        return { type: "This" };
      }
      if (t.value === "function") {
        return this.parseFnExpr(false);
      }
      if (t.value === "async" && this.isKw("function", 1)) {
        this.advance();
        return this.parseFnExpr(true);
      }
    }
    if (t.type === "id") {
      this.advance();
      return { type: "Id", name: t.value };
    }
    if (this.matchPunct("(")) {
      const inner = this.parseExpression();
      this.expectPunct(")");
      return inner;
    }
    if (this.matchPunct("[")) {
      const elements: ({ spread: boolean; expr: Expr } | null)[] = [];
      while (!this.isPunct("]") && this.peek().type !== "eof") {
        if (this.matchPunct(",")) {
          elements.push(null);
          continue;
        }
        const spread = this.matchPunct("...");
        elements.push({ spread, expr: this.parseAssignment() });
        if (!this.matchPunct(",")) break;
      }
      this.expectPunct("]");
      return { type: "Array", elements };
    }
    if (this.isPunct("{")) {
      return this.parseObjectLiteral();
    }

    throw new SyntaxErrorAt(`Unexpected token ${JSON.stringify(t.value || t.type)}`, t.line, t.col);
  }

  private parseFnExpr(isAsync: boolean): Expr {
    this.expectKw("function");
    let name: string | null = null;
    if (this.peek().type === "id") {
      name = this.advance().value;
    }
    const params = this.parseParams();
    const body = this.parseBlock();
    return { type: "FnExpr", name, params, body, isAsync };
  }

  private parseObjectLiteral(): Expr {
    this.expectPunct("{");
    const props: Extract<Expr, { type: "Object" }>["props"] = [];
    while (!this.isPunct("}") && this.peek().type !== "eof") {
      if (this.matchPunct("...")) {
        props.push({ kind: "spread", expr: this.parseAssignment() });
        if (!this.matchPunct(",")) break;
        continue;
      }

      let isAsyncMethod = false;
      let accessor: "get" | "set" | null = null;
      const t0 = this.peek();
      if (
        (t0.type === "id" || t0.type === "kw") &&
        (t0.value === "get" || t0.value === "set") &&
        !this.isPunct(":", 1) &&
        !this.isPunct(",", 1) &&
        !this.isPunct("}", 1) &&
        !this.isPunct("(", 1)
      ) {
        accessor = this.advance().value as "get" | "set";
      } else if (
        t0.type === "kw" &&
        t0.value === "async" &&
        !this.isPunct(":", 1) &&
        !this.isPunct(",", 1) &&
        !this.isPunct("}", 1) &&
        !this.isPunct("(", 1)
      ) {
        isAsyncMethod = true;
        this.advance();
      }

      let computed = false;
      let key: Expr | string;
      if (this.matchPunct("[")) {
        computed = true;
        key = this.parseAssignment();
        this.expectPunct("]");
      } else {
        const kt = this.advance();
        if (kt.type !== "id" && kt.type !== "kw" && kt.type !== "str" && kt.type !== "num") {
          throw new SyntaxErrorAt("Invalid object property key", kt.line, kt.col);
        }
        key = kt.value;
      }

      if (accessor) {
        const params = this.parseParams();
        const body = this.parseBlock();
        props.push({
          kind: accessor,
          key,
          computed,
          fn: { type: "FnExpr", name: null, params, body, isAsync: false },
        });
      } else if (this.isPunct("(")) {
        const params = this.parseParams();
        const body = this.parseBlock();
        props.push({
          kind: "init",
          key,
          computed,
          value: { type: "FnExpr", name: null, params, body, isAsync: isAsyncMethod },
        });
      } else if (this.matchPunct(":")) {
        props.push({ kind: "init", key, computed, value: this.parseAssignment() });
      } else if (typeof key === "string") {
        props.push({ kind: "init", key, computed: false, value: { type: "Id", name: key } });
      } else {
        throw new SyntaxErrorAt("Expected ':' in object literal", this.peek().line, this.peek().col);
      }

      if (!this.matchPunct(",")) break;
    }
    this.expectPunct("}");
    return { type: "Object", props };
  }
}

// ---------------------------------------------------------------------------
// Sandbox Guards
// ---------------------------------------------------------------------------
//
// Scripts share the app's realm: the `Array`, `JSON` or `Object.prototype`
// they see are the app's own. Without guards a script could replace
// `JSON.parse` or `Array.prototype.map` for the whole app, or reach the
// `Function` constructor through `fn.constructor` and run code outside the
// interpreter. NSH's hardened VMs freeze built-in prototypes and disable the
// `Function` constructors, but development builds are not hardened, so the
// interpreter enforces both itself:
// - writes, deletes and the mutating `Object` statics refuse built-ins;
// - reads that would yield a `Function` constructor yield a stub that throws,
//   and reads of the real `Object` yield the guarded one.

/** Returned by a short-circuited `?.` link; `OptChain` turns it into `undefined`. */
const OPTIONAL_SHORT_CIRCUIT: unknown = Object.freeze({ optionalShortCircuit: true });

const PROTECTED_OBJECTS = new WeakSet<object>();

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function protectObject(value: unknown): void {
  if (isObjectLike(value)) PROTECTED_OBJECTS.add(value);
}

/** Protects `value`, the objects its own properties hold and (for functions) their prototypes. */
function protectDeep(value: unknown, depth = 4): void {
  if (!isObjectLike(value) || depth < 0 || PROTECTED_OBJECTS.has(value)) return;
  PROTECTED_OBJECTS.add(value);
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && "value" in desc) protectDeep(desc.value, depth - 1);
  }
}

function assertMutable(target: unknown, action: string): void {
  if (isObjectLike(target) && PROTECTED_OBJECTS.has(target)) {
    throw new TypeError(`${action} on a built-in object is blocked in Rustman script sandbox`);
  }
}

const FUNCTION_CONSTRUCTORS = new Set<unknown>([
  Function,
  Object.getPrototypeOf(async function () {}).constructor,
  Object.getPrototypeOf(function* () {}).constructor,
]);

const BLOCKED_FUNCTION_CONSTRUCTOR = function Function(): never {
  throw new TypeError("The Function constructor is not available in Rustman script sandbox");
};

/** Keys whose values let a script define accessors on objects it cannot write. */
const BLOCKED_READ_KEYS: ReadonlySet<string> = new Set(["__defineGetter__", "__defineSetter__"]);

function sanitizeDescriptor(desc: PropertyDescriptor | undefined): PropertyDescriptor | undefined {
  if (!desc || !("value" in desc)) return desc;
  return { ...desc, value: sanitizeRead(desc.value) };
}

const GUARDED_OBJECT_STATICS: Record<string, unknown> = {
  defineProperty(target: object, key: PropertyKey, desc: PropertyDescriptor) {
    assertMutable(target, "Object.defineProperty");
    return Object.defineProperty(target, key, desc);
  },
  defineProperties(target: object, descs: PropertyDescriptorMap) {
    assertMutable(target, "Object.defineProperties");
    return Object.defineProperties(target, descs);
  },
  assign(target: object, ...sources: unknown[]) {
    assertMutable(target, "Object.assign");
    return Object.assign(target, ...sources);
  },
  setPrototypeOf(target: object, proto: object | null) {
    assertMutable(target, "Object.setPrototypeOf");
    return Object.setPrototypeOf(target, proto);
  },
  freeze<T>(target: T): T {
    assertMutable(target, "Object.freeze");
    return Object.freeze(target);
  },
  seal<T>(target: T): T {
    assertMutable(target, "Object.seal");
    return Object.seal(target);
  },
  preventExtensions<T>(target: T): T {
    assertMutable(target, "Object.preventExtensions");
    return Object.preventExtensions(target);
  },
  getOwnPropertyDescriptor(target: object, key: PropertyKey) {
    return sanitizeDescriptor(Object.getOwnPropertyDescriptor(target, key));
  },
  getOwnPropertyDescriptors(target: object) {
    const all = Object.getOwnPropertyDescriptors(target) as Record<PropertyKey, PropertyDescriptor>;
    for (const key of Reflect.ownKeys(all)) {
      all[key as string] = sanitizeDescriptor(all[key as string]) as PropertyDescriptor;
    }
    return all;
  },
};

/** The `Object` scripts see: the real one with its mutating statics guarded. */
const SANDBOX_OBJECT: unknown = new Proxy(Object, {
  get(target, prop, receiver) {
    if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(GUARDED_OBJECT_STATICS, prop)) {
      return GUARDED_OBJECT_STATICS[prop];
    }
    return Reflect.get(target, prop, receiver);
  },
  set() {
    throw new TypeError("Modifying Object is blocked in Rustman script sandbox");
  },
  defineProperty() {
    throw new TypeError("Modifying Object is blocked in Rustman script sandbox");
  },
  deleteProperty() {
    throw new TypeError("Modifying Object is blocked in Rustman script sandbox");
  },
});

function sanitizeRead(value: unknown): unknown {
  if (typeof value !== "function") return value;
  if (value === Object) return SANDBOX_OBJECT;
  if (FUNCTION_CONSTRUCTORS.has(value)) return BLOCKED_FUNCTION_CONSTRUCTOR;
  return value;
}

(function protectBuiltins(): void {
  const constructors: unknown[] = [
    Object, Function, Array, String, Number, Boolean, Symbol, Date, RegExp,
    Error, TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError,
    Map, Set, WeakMap, WeakSet, Promise, URL, URLSearchParams,
    ArrayBuffer, DataView, Uint8Array, Int8Array, Uint16Array, Int16Array,
    Uint32Array, Int32Array, Float32Array, Float64Array, Uint8ClampedArray,
    Object.getPrototypeOf(Uint8Array),
    ...FUNCTION_CONSTRUCTORS,
  ];
  for (const ctor of constructors) {
    protectObject(ctor);
    if (isObjectLike(ctor)) protectObject((ctor as { prototype?: unknown }).prototype);
  }
  for (const ns of [Math, JSON]) protectObject(ns);
  // Iterator prototypes back for-of, spread and destructuring in the app too.
  const iteratorProtos = [
    Object.getPrototypeOf([][Symbol.iterator]()),
    Object.getPrototypeOf(new Map()[Symbol.iterator]()),
    Object.getPrototypeOf(new Set()[Symbol.iterator]()),
    Object.getPrototypeOf(""[Symbol.iterator]()),
    Object.getPrototypeOf(function* () {}).prototype,
  ];
  for (const proto of iteratorProtos) {
    protectObject(proto);
    protectObject(Object.getPrototypeOf(proto));
  }
  protectObject(SANDBOX_OBJECT);
  protectObject(BLOCKED_FUNCTION_CONSTRUCTOR);
  protectObject(OPTIONAL_SHORT_CIRCUIT);
})();

/** Marks objects shared across scripts (such as the CryptoJS shim) read-only for scripts. */
export function protectSharedSandboxValue(value: unknown): void {
  protectDeep(value);
}

// ---------------------------------------------------------------------------
// Scope & Execution Context
// ---------------------------------------------------------------------------

class Scope {
  private readonly bindings = new Map<string, { value: unknown; isConst: boolean }>();
  public readonly parent: Scope | null;
  public readonly isFunctionScope: boolean;

  constructor(parent: Scope | null, isFunctionScope = false) {
    this.parent = parent;
    this.isFunctionScope = isFunctionScope;
  }

  define(name: string, value: unknown, kind: "var" | "let" | "const"): void {
    if (kind === "var") {
      let target: Scope = this;
      while (!target.isFunctionScope && target.parent) {
        target = target.parent;
      }
      target.bindings.set(name, { value, isConst: false });
      return;
    }
    this.bindings.set(name, { value, isConst: kind === "const" });
  }

  has(name: string): boolean {
    if (this.bindings.has(name)) return true;
    return this.parent ? this.parent.has(name) : false;
  }

  /** A sibling scope holding copies of `names`: the per-iteration bindings of a `for (let …)` loop. */
  copyBindings(names: string[]): Scope {
    const next = new Scope(this.parent, this.isFunctionScope);
    for (const name of names) {
      const slot = this.bindings.get(name);
      if (slot) next.bindings.set(name, { value: slot.value, isConst: slot.isConst });
    }
    return next;
  }

  get(name: string): unknown {
    const slot = this.bindings.get(name);
    if (slot) return slot.value;
    if (this.parent) return this.parent.get(name);
    throw new ReferenceError(`${name} is not defined`);
  }

  set(name: string, value: unknown): void {
    const slot = this.bindings.get(name);
    if (slot) {
      if (slot.isConst) {
        throw new TypeError(`Assignment to constant variable "${name}"`);
      }
      slot.value = value;
      return;
    }
    if (this.parent) {
      this.parent.set(name, value);
      return;
    }
    throw new ReferenceError(`${name} is not defined`);
  }
}

interface ExecContext {
  steps: number;
  maxSteps: number;
  signal?: AbortSignal;
  tick(): void;
}

type EvalGen<T = unknown> = Generator<AwaitRequest, T, unknown>;

function driveSync<T>(gen: EvalGen<T>): T {
  let step = gen.next();
  while (!step.done) {
    if (isAwaitRequest(step.value)) {
      throw new SyntaxError("await is only valid in async functions or top-level scripts");
    }
    step = gen.next();
  }
  return step.value;
}

function driveAsync<T>(gen: EvalGen<T>, ctx: ExecContext): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onNext = (resumeVal?: unknown, isError = false) => {
      try {
        ctx.tick();
        const step = isError ? gen.throw(resumeVal) : gen.next(resumeVal);
        if (step.done) {
          resolve(step.value);
          return;
        }
        if (isAwaitRequest(step.value)) {
          Promise.resolve(step.value[AWAIT_TAG]).then(
            (val) => onNext(val, false),
            (err) => onNext(err, true),
          );
          return;
        }
        onNext(undefined, false);
      } catch (err) {
        reject(err);
      }
    };
    onNext(undefined, false);
  });
}

// ---------------------------------------------------------------------------
// Evaluator
// ---------------------------------------------------------------------------

function hoistDeclarations(stmts: Stmt[], scope: Scope, ctx: ExecContext): void {
  for (const s of stmts) {
    if (s.type === "FnDecl") {
      scope.define(s.name, makeFunction(s.name, s.params, s.body, s.isAsync, scope, ctx, false), "var");
    } else if (s.type === "VarDecl" && s.kind === "var") {
      for (const d of s.decls) {
        hoistPatternVars(d.id, scope);
      }
    } else if (s.type === "Block") {
      hoistDeclarations(s.body, scope, ctx);
    } else if (s.type === "If") {
      hoistDeclarations([s.consequent], scope, ctx);
      if (s.alternate) hoistDeclarations([s.alternate], scope, ctx);
    } else if (s.type === "For" || s.type === "ForIn" || s.type === "ForOf") {
      if (s.type === "For" && s.init && "type" in s.init && s.init.type === "VarDecl" && s.init.kind === "var") {
        for (const d of s.init.decls) hoistPatternVars(d.id, scope);
      }
      if ((s.type === "ForIn" || s.type === "ForOf") && "type" in s.left && s.left.type === "VarDecl" && s.left.kind === "var") {
        for (const d of s.left.decls) hoistPatternVars(d.id, scope);
      }
      hoistDeclarations([s.body], scope, ctx);
    } else if (s.type === "While" || s.type === "DoWhile") {
      hoistDeclarations([s.body], scope, ctx);
    } else if (s.type === "Try") {
      hoistDeclarations(s.block, scope, ctx);
      if (s.catchBody) hoistDeclarations(s.catchBody, scope, ctx);
      if (s.finalizer) hoistDeclarations(s.finalizer, scope, ctx);
    } else if (s.type === "Switch") {
      for (const c of s.cases) hoistDeclarations(c.body, scope, ctx);
    }
  }
}

function collectPatternNames(pat: Pattern, out: string[]): void {
  if (pat.type === "IdPat") {
    out.push(pat.name);
  } else if (pat.type === "DefaultPat") {
    collectPatternNames(pat.left, out);
  } else if (pat.type === "ArrayPat") {
    for (const el of pat.elements) if (el) collectPatternNames(el, out);
    if (pat.rest) collectPatternNames(pat.rest, out);
  } else if (pat.type === "ObjectPat") {
    for (const p of pat.props) collectPatternNames(p.value, out);
    if (pat.rest) collectPatternNames(pat.rest, out);
  }
}

function hoistPatternVars(pat: Pattern, scope: Scope): void {
  if (pat.type === "IdPat") {
    if (!scope.has(pat.name)) scope.define(pat.name, undefined, "var");
  } else if (pat.type === "DefaultPat") {
    hoistPatternVars(pat.left, scope);
  } else if (pat.type === "ArrayPat") {
    for (const el of pat.elements) if (el) hoistPatternVars(el, scope);
    if (pat.rest) hoistPatternVars(pat.rest, scope);
  } else if (pat.type === "ObjectPat") {
    for (const p of pat.props) hoistPatternVars(p.value, scope);
    if (pat.rest) hoistPatternVars(pat.rest, scope);
  }
}

function makeFunction(
  name: string | null,
  params: Pattern[],
  body: Stmt[] | Expr,
  isAsync: boolean,
  closureScope: Scope,
  ctx: ExecContext,
  isArrow: boolean,
  lexicalThis?: unknown,
): (...args: unknown[]) => unknown {
  const fn = function (this: unknown, ...args: unknown[]): unknown {
    const fnScope = new Scope(closureScope, true);
    fnScope.define("this", isArrow ? lexicalThis : this, "const");
    if (!isArrow) {
      fnScope.define("arguments", args, "const");
      if (name) {
        fnScope.define(name, fn, "const");
      }
    }

    const gen = (function* (): EvalGen<unknown> {
      ctx.tick();
      for (let i = 0; i < params.length; i++) {
        const p = params[i];
        if (p.type === "IdPat" && p.name.startsWith("__rest:")) {
          const restName = p.name.slice(7);
          fnScope.define(restName, args.slice(i), "let");
          break;
        }
        yield* bindPattern(p, args[i], "let", fnScope, ctx);
      }

      if (Array.isArray(body)) {
        hoistDeclarations(body, fnScope, ctx);
        const res = yield* execBlock(body, fnScope, ctx);
        if (isFlowSignal(res) && res.tag === RETURN_TAG) {
          return res.value;
        }
        return undefined;
      }
      return yield* evalExpr(body, fnScope, ctx);
    })();

    return isAsync ? driveAsync(gen, ctx) : driveSync(gen);
  };

  if (name) {
    try {
      Object.defineProperty(fn, "name", { value: name, configurable: true });
    } catch {
      // ignore
    }
  }
  return fn;
}

function* bindPattern(
  pat: Pattern,
  value: unknown,
  kind: "var" | "let" | "const" | "assign",
  scope: Scope,
  ctx: ExecContext,
): EvalGen<void> {
  if (pat.type === "IdPat") {
    if (kind === "assign") {
      scope.set(pat.name, value);
    } else {
      scope.define(pat.name, value, kind);
    }
    return;
  }
  if (pat.type === "DefaultPat") {
    const resolved = value === undefined ? yield* evalExpr(pat.right, scope, ctx) : value;
    yield* bindPattern(pat.left, resolved, kind, scope, ctx);
    return;
  }
  if (pat.type === "ArrayPat") {
    const arr = Array.isArray(value) ? value : value != null && typeof (value as Iterable<unknown>)[Symbol.iterator] === "function" ? Array.from(value as Iterable<unknown>) : [];
    for (let i = 0; i < pat.elements.length; i++) {
      const el = pat.elements[i];
      if (el) yield* bindPattern(el, arr[i], kind, scope, ctx);
    }
    if (pat.rest) {
      yield* bindPattern(pat.rest, arr.slice(pat.elements.length), kind, scope, ctx);
    }
    return;
  }
  if (pat.type === "ObjectPat") {
    const obj = value as Record<string, unknown>;
    if (value === null || value === undefined) {
      throw new TypeError(`Cannot destructure property from ${String(value)}`);
    }
    const usedKeys = new Set<string>();
    for (const p of pat.props) {
      const keyName = p.computed
        ? String(yield* evalExpr(p.key as Expr, scope, ctx))
        : (p.key as string);
      usedKeys.add(keyName);
      if (BLOCKED_READ_KEYS.has(keyName)) {
        throw new TypeError(`"${keyName}" is not available in Rustman script sandbox`);
      }
      yield* bindPattern(p.value, sanitizeRead(obj[keyName]), kind, scope, ctx);
    }
    if (pat.rest) {
      const restObj: Record<string, unknown> = {};
      for (const k of Object.keys(obj)) {
        if (!usedKeys.has(k)) restObj[k] = obj[k];
      }
      yield* bindPattern(pat.rest, restObj, kind, scope, ctx);
    }
  }
}

function* execBlock(stmts: Stmt[], scope: Scope, ctx: ExecContext): EvalGen<FlowSignal | undefined> {
  for (const s of stmts) {
    ctx.tick();
    const res = yield* execStmt(s, scope, ctx);
    if (isFlowSignal(res)) return res;
  }
  return undefined;
}

function* execStmt(stmt: Stmt, scope: Scope, ctx: ExecContext): EvalGen<FlowSignal | undefined> {
  ctx.tick();
  switch (stmt.type) {
    case "Empty":
      return undefined;
    case "Block": {
      const inner = new Scope(scope, false);
      hoistDeclarations(stmt.body, inner, ctx);
      return yield* execBlock(stmt.body, inner, ctx);
    }
    case "ExprStmt":
      yield* evalExpr(stmt.expr, scope, ctx);
      return undefined;
    case "VarDecl":
      for (const d of stmt.decls) {
        const val = d.init ? yield* evalExpr(d.init, scope, ctx) : undefined;
        yield* bindPattern(d.id, val, stmt.kind, scope, ctx);
      }
      return undefined;
    case "FnDecl":
      // Hoisted in block / function scope; ensure present for block-scoped cases
      scope.define(
        stmt.name,
        makeFunction(stmt.name, stmt.params, stmt.body, stmt.isAsync, scope, ctx, false),
        "var",
      );
      return undefined;
    case "If": {
      const cond = yield* evalExpr(stmt.test, scope, ctx);
      if (cond) return yield* execStmt(stmt.consequent, scope, ctx);
      if (stmt.alternate) return yield* execStmt(stmt.alternate, scope, ctx);
      return undefined;
    }
    case "While":
      while (yield* evalExpr(stmt.test, scope, ctx)) {
        ctx.tick();
        const res = yield* execStmt(stmt.body, scope, ctx);
        if (isFlowSignal(res)) {
          if (res.tag === BREAK_TAG) break;
          if (res.tag === CONTINUE_TAG) continue;
          return res;
        }
      }
      return undefined;
    case "DoWhile":
      do {
        ctx.tick();
        const res = yield* execStmt(stmt.body, scope, ctx);
        if (isFlowSignal(res)) {
          if (res.tag === BREAK_TAG) break;
          if (res.tag === CONTINUE_TAG) continue;
          return res;
        }
      } while (yield* evalExpr(stmt.test, scope, ctx));
      return undefined;
    case "For": {
      let loopScope = new Scope(scope, false);
      // `let`/`const` bindings get a fresh copy per iteration, so closures
      // made in the body keep that iteration's values.
      const perIteration: string[] = [];
      if (stmt.init) {
        if ("type" in stmt.init && stmt.init.type === "VarDecl") {
          yield* execStmt(stmt.init, loopScope, ctx);
          if (stmt.init.kind !== "var") {
            for (const d of stmt.init.decls) collectPatternNames(d.id, perIteration);
          }
        } else {
          yield* evalExpr(stmt.init as Expr, loopScope, ctx);
        }
      }
      if (perIteration.length > 0) loopScope = loopScope.copyBindings(perIteration);
      while (stmt.test ? Boolean(yield* evalExpr(stmt.test, loopScope, ctx)) : true) {
        ctx.tick();
        const res = yield* execStmt(stmt.body, loopScope, ctx);
        if (isFlowSignal(res)) {
          if (res.tag === BREAK_TAG) break;
          if (res.tag === RETURN_TAG) return res;
        }
        if (perIteration.length > 0) loopScope = loopScope.copyBindings(perIteration);
        if (stmt.update) yield* evalExpr(stmt.update, loopScope, ctx);
      }
      return undefined;
    }
    case "ForIn": {
      const target = yield* evalExpr(stmt.right, scope, ctx);
      if (target === null || target === undefined) return undefined;
      for (const key in target as Record<string, unknown>) {
        ctx.tick();
        const iterScope = new Scope(scope, false);
        yield* assignLoopTarget(stmt.left, key, iterScope, ctx);
        const res = yield* execStmt(stmt.body, iterScope, ctx);
        if (isFlowSignal(res)) {
          if (res.tag === BREAK_TAG) break;
          if (res.tag === CONTINUE_TAG) continue;
          return res;
        }
      }
      return undefined;
    }
    case "ForOf": {
      const iterable = yield* evalExpr(stmt.right, scope, ctx);
      if (iterable === null || iterable === undefined) {
        throw new TypeError(`${String(iterable)} is not iterable`);
      }
      for (const item of iterable as Iterable<unknown>) {
        ctx.tick();
        const iterScope = new Scope(scope, false);
        yield* assignLoopTarget(stmt.left, item, iterScope, ctx);
        const res = yield* execStmt(stmt.body, iterScope, ctx);
        if (isFlowSignal(res)) {
          if (res.tag === BREAK_TAG) break;
          if (res.tag === CONTINUE_TAG) continue;
          return res;
        }
      }
      return undefined;
    }
    case "Switch": {
      const disc = yield* evalExpr(stmt.disc, scope, ctx);
      const swScope = new Scope(scope, false);
      let matched = false;
      let defaultIdx = -1;
      for (let i = 0; i < stmt.cases.length; i++) {
        const c = stmt.cases[i];
        if (c.test === null) {
          defaultIdx = i;
          continue;
        }
        if (!matched) {
          const testVal = yield* evalExpr(c.test, swScope, ctx);
          if (testVal === disc) matched = true;
        }
        if (matched) {
          const res = yield* execBlock(c.body, swScope, ctx);
          if (isFlowSignal(res)) {
            if (res.tag === BREAK_TAG) return undefined;
            return res;
          }
        }
      }
      if (!matched && defaultIdx >= 0) {
        for (let i = defaultIdx; i < stmt.cases.length; i++) {
          const res = yield* execBlock(stmt.cases[i].body, swScope, ctx);
          if (isFlowSignal(res)) {
            if (res.tag === BREAK_TAG) return undefined;
            return res;
          }
        }
      }
      return undefined;
    }
    case "Try": {
      let pendingSignal: FlowSignal | undefined;
      let thrownErr: unknown;
      let hasThrown = false;
      try {
        const tryScope = new Scope(scope, false);
        hoistDeclarations(stmt.block, tryScope, ctx);
        pendingSignal = yield* execBlock(stmt.block, tryScope, ctx);
      } catch (err) {
        if (stmt.catchBody) {
          const catchScope = new Scope(scope, false);
          if (stmt.catchParam) {
            yield* bindPattern(stmt.catchParam, err, "let", catchScope, ctx);
          }
          hoistDeclarations(stmt.catchBody, catchScope, ctx);
          pendingSignal = yield* execBlock(stmt.catchBody, catchScope, ctx);
        } else {
          thrownErr = err;
          hasThrown = true;
        }
      } finally {
        if (stmt.finalizer) {
          const finScope = new Scope(scope, false);
          hoistDeclarations(stmt.finalizer, finScope, ctx);
          const finRes = yield* execBlock(stmt.finalizer, finScope, ctx);
          if (isFlowSignal(finRes)) {
            pendingSignal = finRes;
            hasThrown = false;
          }
        }
      }
      if (hasThrown) throw thrownErr;
      return pendingSignal;
    }
    case "Throw": {
      const err = yield* evalExpr(stmt.arg, scope, ctx);
      throw err;
    }
    case "Return":
      return {
        tag: RETURN_TAG,
        value: stmt.arg ? yield* evalExpr(stmt.arg, scope, ctx) : undefined,
      };
    case "Break":
      return { tag: BREAK_TAG };
    case "Continue":
      return { tag: CONTINUE_TAG };
  }
}

function* assignLoopTarget(
  left: Stmt | Expr,
  value: unknown,
  scope: Scope,
  ctx: ExecContext,
): EvalGen<void> {
  if ("type" in left && left.type === "VarDecl") {
    const decl = left.decls[0];
    if (decl) yield* bindPattern(decl.id, value, left.kind, scope, ctx);
  } else {
    yield* assignToExpr(left as Expr, value, "=", scope, ctx);
  }
}

function applyCompoundOp(op: string, current: unknown, right: unknown): unknown {
  switch (op) {
    case "=":
      return right;
    case "+=":
      return (current as number) + (right as number);
    case "-=":
      return Number(current) - Number(right);
    case "*=":
      return Number(current) * Number(right);
    case "/=":
      return Number(current) / Number(right);
    case "%=":
      return Number(current) % Number(right);
    case "**=":
      return Number(current) ** Number(right);
    case "&=":
      return Number(current) & Number(right);
    case "|=":
      return Number(current) | Number(right);
    case "^=":
      return Number(current) ^ Number(right);
    case "<<=":
      return Number(current) << Number(right);
    case ">>=":
      return Number(current) >> Number(right);
    case ">>>=":
      return Number(current) >>> Number(right);
    default:
      return right;
  }
}

function* assignToExpr(
  left: Expr | Pattern,
  rightVal: unknown,
  op: string,
  scope: Scope,
  ctx: ExecContext,
): EvalGen<unknown> {
  if (left.type === "Id") {
    const next = op === "=" ? rightVal : applyCompoundOp(op, scope.get(left.name), rightVal);
    scope.set(left.name, next);
    return next;
  }
  if (left.type === "Member") {
    const obj = (yield* evalExpr(left.obj, scope, ctx)) as Record<string, unknown>;
    if (obj === OPTIONAL_SHORT_CIRCUIT) {
      throw new SyntaxError("Invalid left-hand side in assignment");
    }
    const key = left.computed
      ? String(yield* evalExpr(left.prop as Expr, scope, ctx))
      : (left.prop as string);
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new TypeError(`Modifying "${key}" is blocked in Rustman script sandbox`);
    }
    assertMutable(obj, `Setting "${key}"`);
    const next = op === "=" ? rightVal : applyCompoundOp(op, obj[key], rightVal);
    obj[key] = next;
    return next;
  }
  if (left.type === "Object" || left.type === "Array") {
    // Simple destructuring assignment: `({ a, b } = obj)` or `[a, b] = arr`
    const pat = exprToPattern(left);
    yield* bindPattern(pat, rightVal, "assign", scope, ctx);
    return rightVal;
  }
  throw new SyntaxError("Invalid assignment target");
}

function exprToPattern(expr: Expr): Pattern {
  if (expr.type === "Id") return { type: "IdPat", name: expr.name };
  if (expr.type === "Assign" && expr.op === "=") {
    return { type: "DefaultPat", left: exprToPattern(expr.left as Expr), right: expr.right };
  }
  if (expr.type === "Array") {
    const elements: (Pattern | null)[] = [];
    let rest: Pattern | null = null;
    for (const el of expr.elements) {
      if (!el) elements.push(null);
      else if (el.spread) rest = exprToPattern(el.expr);
      else elements.push(exprToPattern(el.expr));
    }
    return { type: "ArrayPat", elements, rest };
  }
  if (expr.type === "Object") {
    const props: { key: Expr | string; value: Pattern; computed: boolean }[] = [];
    let rest: Pattern | null = null;
    for (const p of expr.props) {
      if (p.kind === "spread") rest = exprToPattern(p.expr);
      else if (p.kind === "init") {
        props.push({ key: p.key, computed: p.computed, value: exprToPattern(p.value) });
      }
    }
    return { type: "ObjectPat", props, rest };
  }
  throw new SyntaxError("Invalid destructuring assignment pattern");
}

function* evalMember(
  expr: Extract<Expr, { type: "Member" }>,
  scope: Scope,
  ctx: ExecContext,
): EvalGen<{ obj: unknown; key: string; value: unknown; skipped: boolean }> {
  const obj = yield* evalExpr(expr.obj, scope, ctx);
  if (obj === OPTIONAL_SHORT_CIRCUIT) {
    return { obj, key: "", value: OPTIONAL_SHORT_CIRCUIT, skipped: true };
  }
  if (obj === null || obj === undefined) {
    if (expr.optional) {
      return { obj, key: "", value: OPTIONAL_SHORT_CIRCUIT, skipped: true };
    }
    throw new TypeError(`Cannot read properties of ${String(obj)}`);
  }
  const key = expr.computed
    ? String(yield* evalExpr(expr.prop as Expr, scope, ctx))
    : (expr.prop as string);
  if (BLOCKED_READ_KEYS.has(key)) {
    throw new TypeError(`"${key}" is not available in Rustman script sandbox`);
  }
  const val = sanitizeRead((obj as Record<string, unknown>)[key]);
  return { obj, key, value: val, skipped: false };
}

function* evalArgs(
  args: { spread: boolean; expr: Expr }[],
  scope: Scope,
  ctx: ExecContext,
): EvalGen<unknown[]> {
  const out: unknown[] = [];
  for (const a of args) {
    const v = yield* evalExpr(a.expr, scope, ctx);
    if (a.spread) {
      if (Array.isArray(v)) out.push(...v);
      else if (v != null && typeof (v as Iterable<unknown>)[Symbol.iterator] === "function") {
        out.push(...Array.from(v as Iterable<unknown>));
      }
    } else {
      out.push(v);
    }
  }
  return out;
}

function* evalExpr(expr: Expr, scope: Scope, ctx: ExecContext): EvalGen<unknown> {
  ctx.tick();
  switch (expr.type) {
    case "Literal":
      return expr.value;
    case "Regex":
      return new RegExp(expr.pattern, expr.flags);
    case "Id":
      return scope.get(expr.name);
    case "This":
      return scope.has("this") ? scope.get("this") : undefined;
    case "Template": {
      let out = expr.quasis[0];
      for (let i = 0; i < expr.exprs.length; i++) {
        out += String(yield* evalExpr(expr.exprs[i], scope, ctx));
        out += expr.quasis[i + 1];
      }
      return out;
    }
    case "Array": {
      const arr: unknown[] = [];
      for (const el of expr.elements) {
        if (!el) {
          arr.length += 1;
          continue;
        }
        const v = yield* evalExpr(el.expr, scope, ctx);
        if (el.spread) {
          arr.push(...(v as Iterable<unknown>));
        } else {
          arr.push(v);
        }
      }
      return arr;
    }
    case "Object": {
      const obj: Record<string, unknown> = {};
      for (const p of expr.props) {
        if (p.kind === "spread") {
          const src = yield* evalExpr(p.expr, scope, ctx);
          if (src && typeof src === "object") {
            Object.assign(obj, src);
          }
          continue;
        }
        const key = p.computed
          ? String(yield* evalExpr(p.key as Expr, scope, ctx))
          : (p.key as string);
        if (key === "__proto__") continue;
        if (p.kind === "init") {
          obj[key] = yield* evalExpr(p.value, scope, ctx);
        } else {
          const fn = (yield* evalExpr(p.fn, scope, ctx)) as (...args: unknown[]) => unknown;
          Object.defineProperty(obj, key, {
            enumerable: true,
            configurable: true,
            ...(p.kind === "get" ? { get: fn } : { set: fn }),
          });
        }
      }
      return obj;
    }
    case "FnExpr":
      return makeFunction(expr.name, expr.params, expr.body, expr.isAsync, scope, ctx, false);
    case "Arrow": {
      const lexicalThis = scope.has("this") ? scope.get("this") : undefined;
      return makeFunction(null, expr.params, expr.body, expr.isAsync, scope, ctx, true, lexicalThis);
    }
    case "Sequence": {
      let last: unknown;
      for (const e of expr.exprs) last = yield* evalExpr(e, scope, ctx);
      return last;
    }
    case "Await": {
      const val = yield* evalExpr(expr.arg, scope, ctx);
      return yield { [AWAIT_TAG]: val };
    }
    case "Unary": {
      if (expr.op === "typeof") {
        if (expr.arg.type === "Id" && !scope.has(expr.arg.name)) {
          return "undefined";
        }
        return typeof (yield* evalExpr(expr.arg, scope, ctx));
      }
      if (expr.op === "delete") {
        const target = expr.arg.type === "OptChain" ? expr.arg.expr : expr.arg;
        if (target.type === "Member") {
          const m = yield* evalMember(target, scope, ctx);
          if (m.skipped) return true;
          assertMutable(m.obj, `Deleting "${m.key}"`);
          return delete (m.obj as Record<string, unknown>)[m.key];
        }
        return true;
      }
      const val = yield* evalExpr(expr.arg, scope, ctx);
      switch (expr.op) {
        case "!":
          return !val;
        case "~":
          return ~Number(val);
        case "+":
          return +Number(val);
        case "-":
          return -Number(val);
        case "void":
          return undefined;
      }
      return undefined;
    }
    case "Update": {
      const delta = expr.op === "++" ? 1 : -1;
      if (expr.arg.type === "Id") {
        const prev = Number(scope.get(expr.arg.name));
        const next = prev + delta;
        scope.set(expr.arg.name, next);
        return expr.prefix ? next : prev;
      }
      if (expr.arg.type === "Member") {
        const m = yield* evalMember(expr.arg, scope, ctx);
        if (m.skipped) throw new SyntaxError("Invalid update target");
        assertMutable(m.obj, `Updating "${m.key}"`);
        const prev = Number(m.value);
        const next = prev + delta;
        (m.obj as Record<string, unknown>)[m.key] = next;
        return expr.prefix ? next : prev;
      }
      throw new SyntaxError("Invalid update target");
    }
    case "Logical": {
      const left = yield* evalExpr(expr.left, scope, ctx);
      if (expr.op === "&&") return left ? yield* evalExpr(expr.right, scope, ctx) : left;
      if (expr.op === "||") return left ? left : yield* evalExpr(expr.right, scope, ctx);
      return left !== null && left !== undefined ? left : yield* evalExpr(expr.right, scope, ctx);
    }
    case "Binary": {
      const l = yield* evalExpr(expr.left, scope, ctx);
      const r = yield* evalExpr(expr.right, scope, ctx);
      switch (expr.op) {
        case "+":
          return (l as number) + (r as number);
        case "-":
          return Number(l) - Number(r);
        case "*":
          return Number(l) * Number(r);
        case "/":
          return Number(l) / Number(r);
        case "%":
          return Number(l) % Number(r);
        case "**":
          return Number(l) ** Number(r);
        case "==":
          // eslint-disable-next-line eqeqeq
          return l == r;
        case "!=":
          // eslint-disable-next-line eqeqeq
          return l != r;
        case "===":
          return l === r;
        case "!==":
          return l !== r;
        case "<":
          return (l as number) < (r as number);
        case "<=":
          return (l as number) <= (r as number);
        case ">":
          return (l as number) > (r as number);
        case ">=":
          return (l as number) >= (r as number);
        case "<<":
          return Number(l) << Number(r);
        case ">>":
          return Number(l) >> Number(r);
        case ">>>":
          return Number(l) >>> Number(r);
        case "&":
          return Number(l) & Number(r);
        case "|":
          return Number(l) | Number(r);
        case "^":
          return Number(l) ^ Number(r);
        case "in":
          return (l as string) in (r as object);
        case "instanceof":
          return l instanceof (r as new (...args: never[]) => unknown);
      }
      return undefined;
    }
    case "Cond":
      return (yield* evalExpr(expr.test, scope, ctx))
        ? yield* evalExpr(expr.consequent, scope, ctx)
        : yield* evalExpr(expr.alternate, scope, ctx);
    case "Assign": {
      if (expr.op === "&&=" || expr.op === "||=" || expr.op === "??=") {
        const current = yield* evalExpr(expr.left as Expr, scope, ctx);
        const shouldAssign =
          expr.op === "&&=" ? Boolean(current) :
          expr.op === "||=" ? !current :
          current === null || current === undefined;
        if (!shouldAssign) return current;
        const nextVal = yield* evalExpr(expr.right, scope, ctx);
        return yield* assignToExpr(expr.left, nextVal, "=", scope, ctx);
      }
      const rightVal = yield* evalExpr(expr.right, scope, ctx);
      return yield* assignToExpr(expr.left, rightVal, expr.op, scope, ctx);
    }
    case "Member": {
      const m = yield* evalMember(expr, scope, ctx);
      return m.value;
    }
    case "OptChain": {
      const v = yield* evalExpr(expr.expr, scope, ctx);
      return v === OPTIONAL_SHORT_CIRCUIT ? undefined : v;
    }
    case "Call": {
      let thisArg: unknown = undefined;
      let calleeFn: unknown;
      if (expr.callee.type === "Member") {
        const m = yield* evalMember(expr.callee, scope, ctx);
        if (m.skipped) return OPTIONAL_SHORT_CIRCUIT;
        thisArg = m.obj;
        calleeFn = m.value;
      } else {
        calleeFn = yield* evalExpr(expr.callee, scope, ctx);
      }
      if (calleeFn === OPTIONAL_SHORT_CIRCUIT) {
        return OPTIONAL_SHORT_CIRCUIT;
      }
      if (expr.optional && (calleeFn === null || calleeFn === undefined)) {
        return OPTIONAL_SHORT_CIRCUIT;
      }
      if (typeof calleeFn !== "function") {
        throw new TypeError(`${String(calleeFn)} is not a function`);
      }
      const args = yield* evalArgs(expr.args, scope, ctx);
      return calleeFn.apply(thisArg, args);
    }
    case "New": {
      const ctor = yield* evalExpr(expr.callee, scope, ctx);
      if (typeof ctor !== "function") {
        throw new TypeError(`${String(ctor)} is not a constructor`);
      }
      const args = yield* evalArgs(expr.args, scope, ctx);
      return new (ctor as new (...a: unknown[]) => unknown)(...args);
    }
  }
}

// ---------------------------------------------------------------------------
// Public Entry Point
// ---------------------------------------------------------------------------

export interface RunSandboxedOptions {
  code: string;
  globals: Record<string, unknown>;
  signal?: AbortSignal;
  maxSteps?: number;
}

const DEFAULT_MAX_STEPS = 250_000;

// Scripts run once per request and level, so the same text is parsed again
// and again during runs. The evaluator never mutates the AST, so parsed
// programs are shared.
const AST_CACHE_LIMIT = 64;
const astCache = new Map<string, Stmt[]>();

function parseProgramCached(code: string): Stmt[] {
  const hit = astCache.get(code);
  if (hit) {
    astCache.delete(code);
    astCache.set(code, hit);
    return hit;
  }
  const ast = new Parser(code).parseProgram();
  astCache.set(code, ast);
  if (astCache.size > AST_CACHE_LIMIT) {
    const oldest = astCache.keys().next().value;
    if (oldest !== undefined) astCache.delete(oldest);
  }
  return ast;
}

/**
 * Parses and executes JavaScript code inside an isolated capability-based AST
 * sandbox. Supports top-level `await`, async functions, closures, modern ES
 * syntax, synchronous callbacks, and hard step limits against infinite loops.
 */
export async function runSandboxedScript(
  options: RunSandboxedOptions,
): Promise<unknown> {
  const ast = parseProgramCached(options.code);
  const rootScope = new Scope(null, true);

  // Inject safe standard JS builtins (never exposes host APIs like process/fetch)
  const builtins: Record<string, unknown> = {
    undefined,
    NaN,
    Infinity,
    Object: SANDBOX_OBJECT,
    Array,
    String,
    Number,
    Boolean,
    Symbol,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    TypeError,
    RangeError,
    ReferenceError,
    SyntaxError,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    URL,
    URLSearchParams,
    Uint8Array,
    ArrayBuffer,
    DataView,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURI,
    decodeURI,
    encodeURIComponent,
    decodeURIComponent,
    ...options.globals,
  };

  for (const [k, v] of Object.entries(builtins)) {
    rootScope.define(k, v, "let");
  }

  const ctx: ExecContext = {
    steps: 0,
    maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
    signal: options.signal,
    tick() {
      ctx.steps += 1;
      if (ctx.steps > ctx.maxSteps) {
        throw new Error(`Script exceeded maximum execution step limit (${ctx.maxSteps}).`);
      }
      if (ctx.signal?.aborted) {
        throw new Error("Script aborted.");
      }
    },
  };

  hoistDeclarations(ast, rootScope, ctx);
  const gen = execBlock(ast, rootScope, ctx);
  const res = await driveAsync(gen, ctx);
  if (isFlowSignal(res) && res.tag === RETURN_TAG) {
    return res.value;
  }
  return undefined;
}
