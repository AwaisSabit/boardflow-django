"use strict";
/*
 * BoardFlow spreadsheet formula engine (pure, node-testable).
 *
 * Cells hold raw strings. A cell starting with "=" is a formula:
 *   =A1+B2*3        arithmetic with + - * / and parentheses
 *   =SUM(A1:A5)     ranges, also AVERAGE / MIN / MAX / COUNT
 *   =SUM(A1, B2, 10) mixed arguments
 * References are case-insensitive. Empty cells count as 0 in
 * arithmetic and are skipped by AVERAGE/MIN/MAX/COUNT. Text in a
 * referenced cell is an error in arithmetic, skipped in ranges.
 * Errors return {error: "#VALUE!"} style markers, never throw.
 * Circular references return #CYCLE!.
 *
 * computeSheet(cells) -> {ref: {value, display, error}}
 * where cells is {"A1": "10", "A2": "=SUM(A1:A1)"} and value is a
 * number, a string, or null for empty.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.BoardFormula = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  var FUNCTIONS = ["SUM", "AVERAGE", "MIN", "MAX", "COUNT"];
  var REF_RE = /^([A-Za-z]+)([0-9]+)$/;

  function colToIndex(letters) {
    var n = 0;
    letters = letters.toUpperCase();
    for (var i = 0; i < letters.length; i++) {
      n = n * 26 + (letters.charCodeAt(i) - 64);
    }
    return n - 1; // zero-based
  }

  function indexToCol(index) {
    var letters = "";
    var n = index + 1;
    while (n > 0) {
      var rem = (n - 1) % 26;
      letters = String.fromCharCode(65 + rem) + letters;
      n = Math.floor((n - 1) / 26);
    }
    return letters;
  }

  function parseRef(ref) {
    var match = REF_RE.exec(String(ref).trim());
    if (!match) return null;
    return { col: colToIndex(match[1]), row: parseInt(match[2], 10) - 1 };
  }

  function makeRef(col, row) {
    return indexToCol(col) + (row + 1);
  }

  function expandRange(startRef, endRef) {
    var a = parseRef(startRef);
    var b = parseRef(endRef);
    if (!a || !b) return null;
    var refs = [];
    for (var r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
      for (var c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
        refs.push(makeRef(c, r));
      }
    }
    return refs;
  }

  function tokenize(source) {
    var tokens = [];
    var i = 0;
    while (i < source.length) {
      var ch = source[i];
      if (ch === " " || ch === "\t") { i++; continue; }
      if ("+-*/(),:".indexOf(ch) !== -1) {
        tokens.push({ kind: ch });
        i++;
        continue;
      }
      var number = /^[0-9]*\.?[0-9]+/.exec(source.slice(i));
      if (number) {
        tokens.push({ kind: "number", value: parseFloat(number[0]) });
        i += number[0].length;
        continue;
      }
      var word = /^[A-Za-z]+[0-9]*/.exec(source.slice(i));
      if (word) {
        tokens.push({ kind: "word", value: word[0].toUpperCase() });
        i += word[0].length;
        continue;
      }
      throw new Error("#NAME?");
    }
    return tokens;
  }

  /*
   * Recursive descent:
   *   expr   := term (("+"|"-") term)*
   *   term   := factor (("*"|"/") factor)*
   *   factor := number | ref | func "(" args ")" | "(" expr ")" | "-" factor
   *   args   := arg ("," arg)* ; arg := range | expr
   * resolve(ref) -> {value: number|null, error: string|null}
   * resolveRange(refs) -> array of numbers (numeric cells only)
   */
  function evaluateFormula(source, resolve, resolveRange) {
    var tokens = tokenize(source);
    var pos = 0;

    function peek() { return tokens[pos]; }
    function next() { return tokens[pos++]; }
    function expect(kind) {
      var token = next();
      if (!token || token.kind !== kind) throw new Error("#VALUE!");
    }

    function parseExpr() {
      var value = parseTerm();
      while (peek() && (peek().kind === "+" || peek().kind === "-")) {
        var op = next().kind;
        var rhs = parseTerm();
        value = op === "+" ? value + rhs : value - rhs;
      }
      return value;
    }

    function parseTerm() {
      var value = parseFactor();
      while (peek() && (peek().kind === "*" || peek().kind === "/")) {
        var op = next().kind;
        var rhs = parseFactor();
        if (op === "/") {
          if (rhs === 0) throw new Error("#DIV/0!");
          value = value / rhs;
        } else {
          value = value * rhs;
        }
      }
      return value;
    }

    function parseFactor() {
      var token = next();
      if (!token) throw new Error("#VALUE!");
      if (token.kind === "-") return -parseFactor();
      if (token.kind === "+") return parseFactor();
      if (token.kind === "number") return token.value;
      if (token.kind === "(") {
        var inner = parseExpr();
        expect(")");
        return inner;
      }
      if (token.kind === "word") {
        if (FUNCTIONS.indexOf(token.value) !== -1) {
          expect("(");
          var numbers = parseArgs();
          expect(")");
          return applyFunction(token.value, numbers);
        }
        if (parseRef(token.value)) {
          var resolved = resolve(token.value);
          if (resolved.error) throw new Error(resolved.error);
          if (resolved.value === null) return 0; // empty counts as 0
          if (typeof resolved.value !== "number") throw new Error("#VALUE!");
          return resolved.value;
        }
        throw new Error("#NAME?");
      }
      throw new Error("#VALUE!");
    }

    function parseArgs() {
      var numbers = [];
      if (peek() && peek().kind === ")") return numbers;
      for (;;) {
        // Range? word ":" word
        if (
          peek() && peek().kind === "word" && parseRef(peek().value) &&
          tokens[pos + 1] && tokens[pos + 1].kind === ":"
        ) {
          var start = next().value;
          next(); // colon
          var endToken = next();
          if (!endToken || endToken.kind !== "word" || !parseRef(endToken.value)) {
            throw new Error("#REF!");
          }
          var refs = expandRange(start, endToken.value);
          numbers = numbers.concat(resolveRange(refs));
        } else {
          numbers.push(parseExpr());
        }
        if (peek() && peek().kind === ",") {
          next();
          continue;
        }
        break;
      }
      return numbers;
    }

    function applyFunction(name, numbers) {
      if (name === "COUNT") return numbers.length;
      if (!numbers.length) {
        if (name === "SUM") return 0;
        throw new Error("#DIV/0!");
      }
      if (name === "SUM") return numbers.reduce(function (a, b) { return a + b; }, 0);
      if (name === "AVERAGE") {
        return numbers.reduce(function (a, b) { return a + b; }, 0) / numbers.length;
      }
      if (name === "MIN") return Math.min.apply(null, numbers);
      if (name === "MAX") return Math.max.apply(null, numbers);
      throw new Error("#NAME?");
    }

    var result = parseExpr();
    if (pos < tokens.length) throw new Error("#VALUE!");
    return result;
  }

  function formatDisplay(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "number") {
      if (!isFinite(value)) return "#VALUE!";
      var rounded = Math.round(value * 10000) / 10000;
      return String(rounded);
    }
    return String(value);
  }

  /*
   * Compute every cell. Returns {REF: {value, display, error}}.
   * Recalculation is inherent: computeSheet is called fresh after
   * any edit, and precedent values flow through references.
   */
  function computeSheet(cells) {
    var raw = {};
    Object.keys(cells || {}).forEach(function (ref) {
      raw[ref.toUpperCase()] = cells[ref];
    });
    var cache = {};
    var visiting = {};

    function resolve(ref) {
      ref = ref.toUpperCase();
      if (cache[ref]) return cache[ref];
      if (visiting[ref]) return { value: null, error: "#CYCLE!" };
      var text = raw[ref];
      if (text === undefined || text === null || String(text).trim() === "") {
        return { value: null, error: null };
      }
      text = String(text).trim();
      visiting[ref] = true;
      var result;
      if (text.charAt(0) === "=") {
        try {
          var value = evaluateFormula(
            text.slice(1),
            resolve,
            function (refs) {
              var numbers = [];
              refs.forEach(function (r) {
                var cell = resolve(r);
                if (cell.error) throw new Error(cell.error);
                if (typeof cell.value === "number") numbers.push(cell.value);
              });
              return numbers;
            }
          );
          result = { value: value, error: null };
        } catch (err) {
          result = { value: null, error: err.message || "#VALUE!" };
        }
      } else if (/^-?[0-9]*\.?[0-9]+$/.test(text)) {
        result = { value: parseFloat(text), error: null };
      } else {
        result = { value: text, error: null };
      }
      visiting[ref] = false;
      cache[ref] = result;
      return result;
    }

    var output = {};
    Object.keys(raw).forEach(function (ref) {
      var cell = resolve(ref);
      output[ref] = {
        value: cell.value,
        error: cell.error,
        display: cell.error || formatDisplay(cell.value),
      };
    });
    return output;
  }

  /* Numeric series for charting: values of a column range. */
  function columnValues(cells, colIndex, startRow, endRow) {
    var computed = computeSheet(cells);
    var values = [];
    for (var r = startRow; r <= endRow; r++) {
      var cell = computed[makeRef(colIndex, r)];
      values.push(cell && typeof cell.value === "number" ? cell.value : 0);
    }
    return values;
  }

  function columnLabels(cells, colIndex, startRow, endRow) {
    var computed = computeSheet(cells);
    var labels = [];
    for (var r = startRow; r <= endRow; r++) {
      var cell = computed[makeRef(colIndex, r)];
      labels.push(cell ? cell.display : "");
    }
    return labels;
  }

  return {
    FUNCTIONS: FUNCTIONS,
    colToIndex: colToIndex,
    indexToCol: indexToCol,
    parseRef: parseRef,
    makeRef: makeRef,
    expandRange: expandRange,
    evaluateFormula: evaluateFormula,
    computeSheet: computeSheet,
    columnValues: columnValues,
    columnLabels: columnLabels,
    formatDisplay: formatDisplay,
  };
});
