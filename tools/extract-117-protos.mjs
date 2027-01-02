#!/usr/bin/env node
/**
 * Extracts and merges all Protobuf enums, messages, and ConnectRPC service descriptors
 * from the four official Grok Bot 1.17.0 unpacked bundles (read-only):
 *   1. electron-main/proto.cjs
 *   2. electron-main/proto-cold.cjs
 *   3. node-agent-coordinator/main.cjs
 *   4. local-exec-daemon/main.cjs
 *
 * Emits a 100% self-contained, zero-private-dependency TypeScript module at:
 *   src/ogbs/proto/aiserver-v1-descriptors.ts
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_ASAR_117_DIST_DIR = "/home/box/.openclaw/workspace/grok117-bridge/asar-1.17/dist";
export const DEFAULT_OUTPUT_TS_PATH = path.join(REPO_ROOT, "src/ogbs/proto/aiserver-v1-descriptors.ts");

const COMPACT_SHORTHAND_CHARS = "!$%&+-.~:;<>@[]^{}()";
const COMPACT_SHORTHAND_TYPES = "8 5 3 13 12 4 1 9 #0 #1 #2 #3 #4 #5 #6 #7 #8 #9 #10 #11".split(" ");

const WKT_MESSAGE_MAP = new Map([
  ["google.protobuf.Timestamp", "PbTimestamp"],
  ["google.protobuf.Empty", "PbEmpty"],
  ["google.protobuf.Struct", "PbStruct"],
  ["google.protobuf.Value", "PbValue"],
  ["google.protobuf.ListValue", "PbListValue"],
  ["google.protobuf.Duration", "PbDuration"],
  ["google.protobuf.FieldMask", "PbFieldMask"],
  ["google.protobuf.Any", "PbAny"],
]);

const WKT_MESSAGE_SHORT_NAMES = new Set([
  "Timestamp",
  "Empty",
  "Struct",
  "Value",
  "ListValue",
  "Duration",
  "FieldMask",
  "Any",
]);

const WKT_ENUM_MAP = new Map([
  ["google.protobuf.NullValue", "PbNullValue"],
]);

const WKT_ENUM_SHORT_NAMES = new Set(["NullValue"]);

const RESERVED_TS_IDENTS = new Set([
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
  "import", "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw",
  "true", "try", "typeof", "var", "void", "while", "with", "yield", "let", "static",
  "implements", "interface", "package", "private", "protected", "public", "await", "async",
  "Object", "Function", "Boolean", "Symbol", "Error", "Number", "BigInt", "Math", "Date",
  "String", "RegExp", "Array", "Map", "Set", "WeakMap", "WeakSet", "Promise", "Proxy",
  "Reflect", "JSON", "Intl", "ArrayBuffer", "Uint8Array", "DataView", "globalThis",
  "proto3", "MethodKind", "MethodIdempotency", "createRegistry",
  "PbTimestamp", "PbEmpty", "PbStruct", "PbValue", "PbListValue", "PbDuration", "PbFieldMask", "PbAny", "PbNullValue",
  "defineEnum", "defineMessage", "defineService", "enumT",
  "AISERVER_V1_MESSAGES_BY_TYPE_NAME", "AISERVER_V1_ENUMS_BY_TYPE_NAME",
  "AISERVER_V1_SERVICES_BY_TYPE_NAME", "AISERVER_V1_TYPE_REGISTRY",
  "AiserverV1Proto", "SCHEMA_EXTRACTION_STATS",
  "lookupRpcMethod", "parseConnectRpcPath", "lookupMessageType", "lookupEnumType", "isPrunedReadOnlyRpc",
]);

function enumValuePrefix(leafName) {
  return (leafName.charAt(0) + leafName.slice(1).replace(/[A-Z]/g, (ch) => "_" + ch)).toUpperCase() + "_";
}

function enumLocalNames(leafName, names) {
  const prefix = (leafName.charAt(0) + leafName.slice(1).replace(/[A-Z]/g, (ch) => "_" + ch)).toLowerCase() + "_";
  const out = [];
  for (const item of names) {
    if (!item.toLowerCase().startsWith(prefix)) return names.slice();
    const rest = item.slice(prefix.length);
    if (rest === "" || /^[0-9]/.test(rest)) return names.slice();
    out.push(rest);
  }
  return out;
}

function iterEnumSpec(spec, cb) {
  if (typeof spec !== "string") {
    for (const pair of spec) {
      cb(Number(pair[0]), String(pair[1]));
    }
    return;
  }
  if (spec.length === 0) return;
  let nextNo = 0;
  let pos = 0;
  let colon = spec.indexOf(":");
  while (pos <= spec.length) {
    let pipe = spec.indexOf("|", pos);
    if (pipe === -1) pipe = spec.length;
    if (colon !== -1 && colon < pipe) {
      const no = Number(spec.slice(pos, colon));
      cb(no, spec.slice(colon + 1, pipe));
      nextNo = no + 1;
      colon = spec.indexOf(":", pipe + 1);
    } else {
      cb(nextNo++, spec.slice(pos, pipe));
    }
    pos = pipe + 1;
  }
}

export function decodeCompactEnum(pkgPrefix, relName, spec, mode = 1) {
  const leaf = relName.slice(relName.lastIndexOf(".") + 1);
  const values = [];
  if (mode === 1) {
    const pfx = enumValuePrefix(leaf);
    iterEnumSpec(spec, (no, localName) => {
      values.push({ no, name: pfx + localName, localName });
    });
  } else {
    const nos = [];
    const names = [];
    iterEnumSpec(spec, (no, name) => {
      nos.push(no);
      names.push(name);
    });
    const locals = mode === 0 ? enumLocalNames(leaf, names) : mode;
    for (let i = 0; i < nos.length; i++) {
      values.push({ no: nos[i], name: names[i], localName: locals[i] });
    }
  }
  return { typeName: pkgPrefix + relName, values };
}

function shorthandType(ch) {
  const idx = COMPACT_SHORTHAND_CHARS.indexOf(ch);
  return idx === -1 ? undefined : COMPACT_SHORTHAND_TYPES[idx];
}

function scalarNum(s) {
  return s === "" ? 9 : Number(s);
}

function resolveTypeSpec(deps, spec, ownerTypeName) {
  if (spec.charAt(0) !== "#") {
    return { kind: "scalar", T: scalarNum(spec) };
  }
  const idx = Number(spec.slice(1));
  const dep = deps[idx];
  if (!dep) {
    throw new Error(`Unresolved compact type dependency ${spec} on ${ownerTypeName}`);
  }
  return { kind: dep.kind, T: dep.typeName };
}

function modifierObj(mod) {
  if (mod === "?") return { opt: true };
  if (mod === "*") return { repeated: true };
  if (mod === undefined) return {};
  return { oneof: mod };
}

export function decodeCompactFields(dslStr, deps, ownerTypeName = "") {
  const parts = dslStr.split("|");
  const fields = [];
  let nextNo = 1;
  for (let u = 1; u < parts.length; u++) {
    const p = parts[u].split(" ");
    let jsonName;
    const last = p[p.length - 1];
    if (last !== undefined && last.charAt(0) === "=") {
      jsonName = last.slice(1);
      p.pop();
    }
    const c0 = p[0].charCodeAt(0);
    const hasExplicitNo = c0 >= 48 && c0 <= 57;
    const no = hasExplicitNo ? Number(p[0]) : nextNo;
    nextNo = no + 1;
    const idx = hasExplicitNo ? 1 : 0;
    let name = p[idx];
    let typePart = p[idx + 1] === undefined ? "" : p[idx + 1];
    let modPart = p[idx + 2];
    const tailTarget = typePart === "" ? name : typePart;
    const tailChar = tailTarget.charAt(tailTarget.length - 1);
    if (tailChar === "?" || tailChar === "*") {
      modPart = tailChar;
      if (typePart === "") name = name.slice(0, -1);
      else typePart = typePart.slice(0, -1);
    }
    const sh = shorthandType(name.charAt(name.length - 1));
    if (sh !== undefined) {
      name = name.slice(0, -1);
      modPart = typePart === "" ? modPart : typePart;
      typePart = sh;
    }
    const comma = typePart.indexOf(",");
    if (comma !== -1) {
      const f = {
        no,
        name,
        kind: "map",
        K: scalarNum(typePart.slice(0, comma)),
        V: resolveTypeSpec(deps, typePart.slice(comma + 1), ownerTypeName),
      };
      if (jsonName !== undefined) f.jsonName = jsonName;
      fields.push(f);
      continue;
    }
    const f = Object.assign({ no, name }, resolveTypeSpec(deps, typePart, ownerTypeName), modifierObj(modPart));
    if (jsonName !== undefined) f.jsonName = jsonName;
    fields.push(f);
  }
  return fields;
}

function lowerCamel(pascal) {
  return pascal.length === 0 ? pascal : pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function parseSingleBundle(label, filePath) {
  const src = fs.readFileSync(filePath, "utf8");
  const sha256 = crypto.createHash("sha256").update(src).digest("hex");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  const exprs = new Map();
  const explicitTypeNames = new Map();
  const explicitFields = new Map();
  const explicitEnums = new Map();
  const rawServiceLiterals = [];

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      exprs.set(node.name.text, node.initializer);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isIdentifier(node.left)) {
        if (!exprs.has(node.left.text)) {
          exprs.set(node.left.text, node.right);
        }
      } else if (ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression)) {
        const target = node.left.expression.text;
        const prop = node.left.name.text;
        if (prop === "typeName" && ts.isStringLiteral(node.right)) {
          explicitTypeNames.set(target, node.right.text);
        } else if (prop === "fields") {
          explicitFields.set(target, node.right);
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "setEnumType" &&
        node.arguments.length >= 3
      ) {
        const idNode = node.arguments[0];
        const nameNode = node.arguments[1];
        const arrNode = node.arguments[2];
        if (ts.isIdentifier(idNode) && ts.isStringLiteral(nameNode) && ts.isArrayLiteralExpression(arrNode)) {
          explicitEnums.set(idNode.text, { typeName: nameNode.text, arrNode });
        }
      }
    } else if (ts.isObjectLiteralExpression(node)) {
      let tnInit;
      let methodsObj;
      for (const p of node.properties) {
        if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
          if (p.name.text === "typeName") tnInit = p.initializer;
          if (p.name.text === "methods" && ts.isObjectLiteralExpression(p.initializer)) methodsObj = p.initializer;
        }
      }
      if (tnInit && methodsObj) {
        rawServiceLiterals.push({ tnInit, methodsObj });
      }
    }

    if (
      ts.isClassExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isFunctionDeclaration(node)
    ) {
      return;
    }
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      if (node.parameters.length > 0) return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);

  function evalLiteral(node, seen = new Set()) {
    if (!node) return undefined;
    if (ts.isParenthesizedExpression(node)) return evalLiteral(node.expression, seen);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (ts.isPrefixUnaryExpression(node)) {
      const v = evalLiteral(node.operand, seen);
      if (node.operator === ts.SyntaxKind.ExclamationToken && typeof v === "number") return v === 0;
      if (node.operator === ts.SyntaxKind.MinusToken && typeof v === "number") return -v;
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.map((el) => evalLiteral(el, seen));
    }
    if (ts.isIdentifier(node)) {
      if (seen.has(node.text)) return undefined;
      seen.add(node.text);
      const init = exprs.get(node.text);
      return init ? evalLiteral(init, seen) : undefined;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.name.text === "typeName"
    ) {
      const targetObj = exprs.get(node.expression.text);
      if (targetObj && ts.isObjectLiteralExpression(targetObj)) {
        for (const p of targetObj.properties) {
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "typeName") {
            return evalLiteral(p.initializer, seen);
          }
        }
      }
    }
    return undefined;
  }

  // Resolve base message package prefixes ($p)
  const basePkg = new Map();
  for (const [id, init] of exprs) {
    if (ts.isClassExpression(init)) {
      for (const m of init.members) {
        if (ts.isPropertyDeclaration(m) && m.name && m.name.getText(sf) === "$p" && m.initializer) {
          const pkg = evalLiteral(m.initializer);
          if (typeof pkg === "string") basePkg.set(id, pkg);
        }
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, init] of exprs) {
      if (basePkg.has(id) || !ts.isClassExpression(init) || !init.heritageClauses) continue;
      for (const hc of init.heritageClauses) {
        for (const t of hc.types) {
          if (ts.isIdentifier(t.expression) && basePkg.has(t.expression.text)) {
            basePkg.set(id, basePkg.get(t.expression.text));
            changed = true;
          }
        }
      }
    }
  }

  const byVar = new Map();

  // 1. Explicit enums
  for (const [id, info] of explicitEnums) {
    const values = info.arrNode.elements.map((el) => {
      let no = 0;
      let name = "";
      let localName;
      for (const p of el.properties) {
        if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
          if (p.name.text === "no") no = Number(evalLiteral(p.initializer));
          if (p.name.text === "name") name = String(evalLiteral(p.initializer));
          if (p.name.text === "localName") localName = String(evalLiteral(p.initializer));
        }
      }
      return { no, name, localName: localName ?? name };
    });
    byVar.set(id, { kind: "enum", typeName: info.typeName, values });
  }

  // 2. Compact enums
  for (const [id, init] of exprs) {
    if (!ts.isCallExpression(init) || init.arguments.length < 4) continue;
    const pkg = evalLiteral(init.arguments[1]);
    const relName = evalLiteral(init.arguments[2]);
    if (typeof pkg === "string" && typeof relName === "string" && /^[a-z0-9_.]+\.$/.test(pkg)) {
      const spec = evalLiteral(init.arguments[3]);
      const mode = init.arguments[4] ? evalLiteral(init.arguments[4]) : 1;
      byVar.set(id, { kind: "enum", ...decodeCompactEnum(pkg, relName, spec, mode) });
    }
  }

  // 3. Explicit & compact message headers
  const rawMsgMeta = new Map();
  for (const [id, tn] of explicitTypeNames) {
    byVar.set(id, { kind: "message", typeName: tn, fields: [] });
    rawMsgMeta.set(id, { explicit: true, typeName: tn, fieldsNode: explicitFields.get(id), selfName: undefined });
  }
  for (const [id, init] of exprs) {
    if (!ts.isClassExpression(init)) continue;
    const pkg = basePkg.get(id);
    if (!pkg) continue;
    const selfName = init.name ? init.name.text : undefined;
    for (const m of init.members) {
      if (m.name && m.name.getText(sf) === "$") {
        let dslStr;
        let depNodes = [];
        if (ts.isPropertyDeclaration(m) && m.initializer) {
          dslStr = evalLiteral(m.initializer);
        } else if (ts.isMethodDeclaration(m) && m.body) {
          const ret = m.body.statements.find(ts.isReturnStatement);
          if (
            ret &&
            ret.expression &&
            ts.isArrayLiteralExpression(ret.expression) &&
            ret.expression.elements.length > 0
          ) {
            dslStr = evalLiteral(ret.expression.elements[0]);
            depNodes = ret.expression.elements.slice(1);
          }
        }
        if (typeof dslStr === "string") {
          const bar = dslStr.indexOf("|");
          const shortName = bar === -1 ? dslStr : dslStr.slice(0, bar);
          const typeName = pkg + shortName;
          byVar.set(id, { kind: "message", typeName, fields: [] });
          rawMsgMeta.set(id, { explicit: false, typeName, dslStr, depNodes, selfName });
        }
      }
    }
  }

  function resolveTypeRef(node, selfName, selfTypeName, seen = new Set()) {
    if (!node) return undefined;
    if (ts.isParenthesizedExpression(node)) return resolveTypeRef(node.expression, selfName, selfTypeName, seen);
    if (ts.isIdentifier(node)) {
      if (selfName && node.text === selfName) {
        return { kind: "message", typeName: selfTypeName };
      }
      if (byVar.has(node.text)) return byVar.get(node.text);
      if (WKT_MESSAGE_SHORT_NAMES.has(node.text)) {
        return { kind: "message", typeName: "google.protobuf." + node.text };
      }
      if (WKT_ENUM_SHORT_NAMES.has(node.text)) {
        return { kind: "enum", typeName: "google.protobuf." + node.text };
      }
      if (seen.has(node.text)) return undefined;
      seen.add(node.text);
      const init = exprs.get(node.text);
      if (init) return resolveTypeRef(init, selfName, selfTypeName, seen);
    }
    if (ts.isPropertyAccessExpression(node)) {
      const prop = node.name.text;
      if (WKT_MESSAGE_SHORT_NAMES.has(prop)) {
        return { kind: "message", typeName: "google.protobuf." + prop };
      }
      if (WKT_ENUM_SHORT_NAMES.has(prop)) {
        return { kind: "enum", typeName: "google.protobuf." + prop };
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "getEnumType" &&
      node.arguments.length === 1
    ) {
      return resolveTypeRef(node.arguments[0], selfName, selfTypeName, seen);
    }
    return undefined;
  }

  // 4. Decode message fields
  for (const [id, meta] of rawMsgMeta) {
    const entry = byVar.get(id);
    if (!meta.explicit) {
      const deps = meta.depNodes.map((dn) => {
        const ref = resolveTypeRef(dn, meta.selfName, meta.typeName);
        if (!ref) {
          throw new Error(`[${label}] Unresolved field type reference '${dn.getText(sf)}' in ${meta.typeName}`);
        }
        return ref;
      });
      entry.fields = decodeCompactFields(meta.dslStr, deps, meta.typeName);
    } else if (meta.fieldsNode && !WKT_MESSAGE_MAP.has(meta.typeName)) {
      let arr;
      if (ts.isCallExpression(meta.fieldsNode) && meta.fieldsNode.arguments.length > 0) {
        const fn = meta.fieldsNode.arguments[0];
        if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
          if (ts.isArrayLiteralExpression(fn.body)) {
            arr = fn.body;
          } else if (ts.isBlock(fn.body)) {
            const ret = fn.body.statements.find(ts.isReturnStatement);
            if (ret && ret.expression && ts.isArrayLiteralExpression(ret.expression)) {
              arr = ret.expression;
            }
          }
        }
      }
      if (arr) {
        entry.fields = arr.elements.map((el) => {
          const f = {};
          for (const p of el.properties) {
            if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
            const k = p.name.text;
            if (k === "T") {
              const lit = evalLiteral(p.initializer);
              if (typeof lit === "number") {
                f.T = lit;
              } else {
                const ref = resolveTypeRef(p.initializer, meta.selfName, meta.typeName);
                if (!ref) {
                  throw new Error(
                    `[${label}] Unresolved explicit field T '${p.initializer.getText(sf)}' in ${meta.typeName}`,
                  );
                }
                f.T = ref.typeName;
              }
            } else {
              f[k] = evalLiteral(p.initializer);
            }
          }
          return f;
        });
      }
    }
  }

  // 5. Decode service method descriptors
  function evalMethodObject(node, seen = new Set()) {
    if (!node) return undefined;
    if (ts.isIdentifier(node)) {
      if (seen.has(node.text)) return undefined;
      seen.add(node.text);
      return evalMethodObject(exprs.get(node.text), seen);
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "methods" &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const targetSvc = exprs.get(node.expression.expression.text);
      if (targetSvc && ts.isObjectLiteralExpression(targetSvc)) {
        const mProp = targetSvc.properties.find(
          (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "methods",
        );
        if (mProp && ts.isPropertyAssignment(mProp) && ts.isObjectLiteralExpression(mProp.initializer)) {
          const sub = mProp.initializer.properties.find(
            (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === node.name.text,
          );
          if (sub && ts.isPropertyAssignment(sub)) {
            return evalMethodObject(sub.initializer, seen);
          }
        }
      }
    }
    if (ts.isObjectLiteralExpression(node)) {
      let name;
      let I;
      let O;
      let kind = 0;
      let idempotency;
      for (const p of node.properties) {
        if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
        const k = p.name.text;
        if (k === "name") name = evalLiteral(p.initializer);
        else if (k === "I") I = resolveTypeRef(p.initializer)?.typeName;
        else if (k === "O") O = resolveTypeRef(p.initializer)?.typeName;
        else if (k === "kind") kind = Number(evalLiteral(p.initializer) ?? 0);
        else if (k === "idempotency") idempotency = Number(evalLiteral(p.initializer));
      }
      if (typeof name === "string" && typeof I === "string" && typeof O === "string") {
        return { name, I, O, kind, ...(idempotency !== undefined ? { idempotency } : {}) };
      }
    }
    return undefined;
  }

  const services = new Map();
  for (const { tnInit, methodsObj } of rawServiceLiterals) {
    const svcTypeName = evalLiteral(tnInit);
    if (typeof svcTypeName !== "string" || !svcTypeName.includes(".")) continue;
    let svc = services.get(svcTypeName);
    if (!svc) {
      svc = { typeName: svcTypeName, methods: new Map() };
      services.set(svcTypeName, svc);
    }
    for (const prop of methodsObj.properties) {
      if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
      const localName = prop.name.text;
      const m = evalMethodObject(prop.initializer);
      if (m) {
        svc.methods.set(m.name, { localName, ...m });
      }
    }
  }

  const enums = new Map();
  const messages = new Map();
  for (const item of byVar.values()) {
    if (item.kind === "enum" && !WKT_ENUM_MAP.has(item.typeName)) {
      enums.set(item.typeName, { typeName: item.typeName, values: item.values });
    } else if (item.kind === "message" && !WKT_MESSAGE_MAP.has(item.typeName)) {
      messages.set(item.typeName, { typeName: item.typeName, fields: item.fields });
    }
  }

  return { label, filePath, sha256, enums, messages, services };
}

function addSupplementarySchemas(enums, messages, services) {
  // 1. AnalyticsService/BootstrapStatsig (verified from electron-main/main-app.cjs @ 765098)
  if (!enums.has("aiserver.v1.StatsigCustomerViewMode")) {
    enums.set("aiserver.v1.StatsigCustomerViewMode", {
      typeName: "aiserver.v1.StatsigCustomerViewMode",
      values: [
        { no: 0, name: "STATSIG_CUSTOMER_VIEW_MODE_UNSPECIFIED", localName: "UNSPECIFIED" },
        { no: 1, name: "STATSIG_CUSTOMER_VIEW_MODE_PERSONAL", localName: "PERSONAL" },
        { no: 2, name: "STATSIG_CUSTOMER_VIEW_MODE_ENTERPRISE", localName: "ENTERPRISE" },
      ],
    });
  }
  if (!messages.has("aiserver.v1.BootstrapStatsigNameFilter")) {
    messages.set("aiserver.v1.BootstrapStatsigNameFilter", {
      typeName: "aiserver.v1.BootstrapStatsigNameFilter",
      fields: [
        { no: 1, name: "gates", kind: "scalar", T: 9, repeated: true },
        { no: 2, name: "configs", kind: "scalar", T: 9, repeated: true },
        { no: 3, name: "layers", kind: "scalar", T: 9, repeated: true },
      ],
    });
  }
  if (!messages.has("aiserver.v1.BootstrapStatsigRequest")) {
    messages.set("aiserver.v1.BootstrapStatsigRequest", {
      typeName: "aiserver.v1.BootstrapStatsigRequest",
      fields: [
        { no: 1, name: "operating_system", kind: "scalar", T: 9, opt: true },
        { no: 2, name: "customer_view_mode", kind: "enum", T: "aiserver.v1.StatsigCustomerViewMode", opt: true },
        { no: 3, name: "previous_response_hash", kind: "scalar", T: 9, opt: true },
        { no: 4, name: "name_filter", kind: "message", T: "aiserver.v1.BootstrapStatsigNameFilter", opt: true },
      ],
    });
  }
  if (!messages.has("aiserver.v1.BootstrapStatsigResponse")) {
    messages.set("aiserver.v1.BootstrapStatsigResponse", {
      typeName: "aiserver.v1.BootstrapStatsigResponse",
      fields: [
        { no: 1, name: "config", kind: "scalar", T: 9 },
        { no: 2, name: "not_modified", kind: "scalar", T: 8, opt: true },
        { no: 3, name: "response_hash", kind: "scalar", T: 9, opt: true },
      ],
    });
  }
  const analyticsSvc = services.get("aiserver.v1.AnalyticsService");
  if (analyticsSvc && !analyticsSvc.methods.has("BootstrapStatsig")) {
    analyticsSvc.methods.set("BootstrapStatsig", {
      localName: "bootstrapStatsig",
      name: "BootstrapStatsig",
      I: "aiserver.v1.BootstrapStatsigRequest",
      O: "aiserver.v1.BootstrapStatsigResponse",
      kind: 0,
    });
  }

  // 2. AgentStoreService/PresignAgentStoreWrites (e4c9fc7 store write presign parity with PresignAgentStoreReads)
  if (!messages.has("aiserver.v1.AgentStoreWriteInstruction")) {
    messages.set("aiserver.v1.AgentStoreWriteInstruction", {
      typeName: "aiserver.v1.AgentStoreWriteInstruction",
      fields: [
        { no: 1, name: "rel_path", kind: "scalar", T: 9 },
        { no: 2, name: "url", kind: "scalar", T: 9 },
        { no: 3, name: "headers", kind: "map", K: 9, V: { kind: "scalar", T: 9 } },
        { no: 4, name: "etag", kind: "scalar", T: 9, opt: true },
      ],
    });
  }
  if (!messages.has("aiserver.v1.PresignAgentStoreWritesRequest")) {
    messages.set("aiserver.v1.PresignAgentStoreWritesRequest", {
      typeName: "aiserver.v1.PresignAgentStoreWritesRequest",
      fields: [
        { no: 1, name: "agent_id", kind: "scalar", T: 9, opt: true },
        { no: 2, name: "rel_paths", kind: "scalar", T: 9, repeated: true },
        { no: 3, name: "share_id", kind: "scalar", T: 9, opt: true },
        { no: 4, name: "store_id", kind: "scalar", T: 9 },
      ],
    });
  }
  if (!messages.has("aiserver.v1.PresignAgentStoreWritesResponse")) {
    messages.set("aiserver.v1.PresignAgentStoreWritesResponse", {
      typeName: "aiserver.v1.PresignAgentStoreWritesResponse",
      fields: [
        { no: 1, name: "instructions", kind: "message", T: "aiserver.v1.AgentStoreWriteInstruction", repeated: true },
      ],
    });
  }
  const storeSvc = services.get("aiserver.v1.AgentStoreService");
  if (storeSvc && !storeSvc.methods.has("PresignAgentStoreWrites")) {
    storeSvc.methods.set("PresignAgentStoreWrites", {
      localName: "presignAgentStoreWrites",
      name: "PresignAgentStoreWrites",
      I: "aiserver.v1.PresignAgentStoreWritesRequest",
      O: "aiserver.v1.PresignAgentStoreWritesResponse",
      kind: 0,
    });
  }

  // 3. AiService/ReportAgentFeedback (e4c9fc7-core.cjs:53060-53107 authoritative 7-field schema)
  if (!enums.has("aiserver.v1.ReportAgentFeedbackRequest.Sentiment")) {
    enums.set("aiserver.v1.ReportAgentFeedbackRequest.Sentiment", {
      typeName: "aiserver.v1.ReportAgentFeedbackRequest.Sentiment",
      values: [
        { no: 0, name: "SENTIMENT_UNSPECIFIED", localName: "UNSPECIFIED" },
        { no: 1, name: "SENTIMENT_UP", localName: "UP" },
        { no: 2, name: "SENTIMENT_DOWN", localName: "DOWN" },
        { no: 3, name: "SENTIMENT_RETRACTED", localName: "RETRACTED" },
      ],
    });
  }
  if (!enums.has("aiserver.v1.ReportAgentFeedbackRequest.Source")) {
    enums.set("aiserver.v1.ReportAgentFeedbackRequest.Source", {
      typeName: "aiserver.v1.ReportAgentFeedbackRequest.Source",
      values: [
        { no: 0, name: "SOURCE_UNSPECIFIED", localName: "UNSPECIFIED" },
        { no: 1, name: "SOURCE_IDE", localName: "IDE" },
        { no: 2, name: "SOURCE_GLASS", localName: "GLASS" },
        { no: 3, name: "SOURCE_SAND", localName: "SAND" },
      ],
    });
  }
  if (!enums.has("aiserver.v1.ReportAgentFeedbackRequest.Variant")) {
    enums.set("aiserver.v1.ReportAgentFeedbackRequest.Variant", {
      typeName: "aiserver.v1.ReportAgentFeedbackRequest.Variant",
      values: [
        { no: 0, name: "VARIANT_UNSPECIFIED", localName: "UNSPECIFIED" },
        { no: 1, name: "VARIANT_PROMINENT", localName: "PROMINENT" },
        { no: 2, name: "VARIANT_INLINE", localName: "INLINE" },
      ],
    });
  }
  if (!messages.has("aiserver.v1.ReportAgentFeedbackRequest")) {
    messages.set("aiserver.v1.ReportAgentFeedbackRequest", {
      typeName: "aiserver.v1.ReportAgentFeedbackRequest",
      fields: [
        { no: 1, name: "request_id", kind: "scalar", T: 9 },
        { no: 2, name: "sentiment", kind: "enum", T: "aiserver.v1.ReportAgentFeedbackRequest.Sentiment" },
        { no: 3, name: "categories", kind: "scalar", T: 9, repeated: true },
        { no: 4, name: "comment", kind: "scalar", T: 9, opt: true },
        { no: 5, name: "canonical_model_name", kind: "scalar", T: 9, opt: true },
        { no: 6, name: "source", kind: "enum", T: "aiserver.v1.ReportAgentFeedbackRequest.Source", opt: true },
        { no: 7, name: "variant", kind: "enum", T: "aiserver.v1.ReportAgentFeedbackRequest.Variant", opt: true },
      ],
    });
  }
  if (!messages.has("aiserver.v1.ReportAgentFeedbackResponse")) {
    messages.set("aiserver.v1.ReportAgentFeedbackResponse", {
      typeName: "aiserver.v1.ReportAgentFeedbackResponse",
      fields: [],
    });
  }
  const aiSvc = services.get("aiserver.v1.AiService");
  if (aiSvc && !aiSvc.methods.has("ReportAgentFeedback")) {
    aiSvc.methods.set("ReportAgentFeedback", {
      localName: "reportAgentFeedback",
      name: "ReportAgentFeedback",
      I: "aiserver.v1.ReportAgentFeedbackRequest",
      O: "aiserver.v1.ReportAgentFeedbackResponse",
      kind: 0,
    });
  }
}

export function extract117ProtoCatalog(asarDistDir = DEFAULT_ASAR_117_DIST_DIR) {
  const sources = [
    ["electron-main/proto.cjs", path.join(asarDistDir, "electron-main/proto.cjs")],
    ["electron-main/proto-cold.cjs", path.join(asarDistDir, "electron-main/proto-cold.cjs")],
    ["node-agent-coordinator/main.cjs", path.join(asarDistDir, "node-agent-coordinator/main.cjs")],
    ["local-exec-daemon/main.cjs", path.join(asarDistDir, "local-exec-daemon/main.cjs")],
  ];

  const parsedBundles = sources.map(([label, fp]) => parseSingleBundle(label, fp));

  const enums = new Map();
  const messages = new Map();
  const services = new Map();

  for (const b of parsedBundles) {
    for (const [tn, en] of b.enums) {
      if (!enums.has(tn)) enums.set(tn, en);
    }
    for (const [tn, msg] of b.messages) {
      if (!messages.has(tn)) {
        messages.set(tn, { typeName: tn, fields: msg.fields.slice() });
      } else {
        // Merge any extra field numbers if a future bundle adds tags
        const existing = messages.get(tn);
        const byNo = new Map(existing.fields.map((f) => [f.no, f]));
        for (const f of msg.fields) {
          if (!byNo.has(f.no)) {
            existing.fields.push(f);
            byNo.set(f.no, f);
          }
        }
        existing.fields.sort((a, c) => a.no - c.no);
      }
    }
    for (const [stn, svc] of b.services) {
      let merged = services.get(stn);
      if (!merged) {
        merged = { typeName: stn, methods: new Map() };
        services.set(stn, merged);
      }
      for (const [mName, mDesc] of svc.methods) {
        if (!merged.methods.has(mName)) {
          merged.methods.set(mName, mDesc);
        }
      }
    }
  }

  addSupplementarySchemas(enums, messages, services);

  return {
    bundles: parsedBundles.map((b) => ({
      label: b.label,
      sha256: b.sha256,
      enumCount: b.enums.size,
      messageCount: b.messages.size,
      serviceCount: b.services.size,
    })),
    enums,
    messages,
    services,
  };
}

function makeSafeExportIdent(typeName, kindSuffix, usedIdents) {
  let base;
  if (typeName.startsWith("aiserver.v1.")) {
    base = typeName.slice("aiserver.v1.".length).replace(/[^A-Za-z0-9_$]/g, "_");
  } else if (typeName.startsWith("agent.v1.")) {
    base = "AgentV1_" + typeName.slice("agent.v1.".length).replace(/[^A-Za-z0-9_$]/g, "_");
  } else if (typeName.startsWith("anyrun.v1.")) {
    base = "AnyrunV1_" + typeName.slice("anyrun.v1.".length).replace(/[^A-Za-z0-9_$]/g, "_");
  } else if (typeName.startsWith("internapi.v1.")) {
    base = "InternapiV1_" + typeName.slice("internapi.v1.".length).replace(/[^A-Za-z0-9_$]/g, "_");
  } else if (typeName.startsWith("opentelemetry.proto.")) {
    base = "Otel_" + typeName.slice("opentelemetry.proto.".length).replace(/[^A-Za-z0-9_$]/g, "_");
  } else {
    base = typeName.replace(/[^A-Za-z0-9_$]/g, "_");
  }
  if (/^[0-9]/.test(base)) base = "_" + base;
  let candidate = base;
  if (RESERVED_TS_IDENTS.has(candidate) || usedIdents.has(candidate)) {
    candidate = `${base}_${kindSuffix}`;
  }
  let n = 2;
  while (RESERVED_TS_IDENTS.has(candidate) || usedIdents.has(candidate)) {
    candidate = `${base}_${kindSuffix}${n++}`;
  }
  usedIdents.add(candidate);
  return candidate;
}

export function generateDescriptorsSource(catalog) {
  const usedIdents = new Set();
  const enumIdentByType = new Map(WKT_ENUM_MAP);
  const msgIdentByType = new Map(WKT_MESSAGE_MAP);
  const svcIdentByType = new Map();

  const sortedServices = [...catalog.services.values()].sort((a, b) => a.typeName.localeCompare(b.typeName));
  const sortedEnums = [...catalog.enums.values()].sort((a, b) => a.typeName.localeCompare(b.typeName));
  const sortedMessages = [...catalog.messages.values()].sort((a, b) => a.typeName.localeCompare(b.typeName));

  // Reserve service identifiers first so GrokBotService, DashboardService, etc. always keep clean primary names
  for (const svc of sortedServices) {
    svcIdentByType.set(svc.typeName, makeSafeExportIdent(svc.typeName, "Service", usedIdents));
  }
  for (const en of sortedEnums) {
    enumIdentByType.set(en.typeName, makeSafeExportIdent(en.typeName, "Enum", usedIdents));
  }
  for (const msg of sortedMessages) {
    msgIdentByType.set(msg.typeName, makeSafeExportIdent(msg.typeName, "Message", usedIdents));
  }

  function formatTypeRef(kind, typeRef) {
    if (kind === "scalar") return String(typeRef);
    if (kind === "enum") {
      const id = enumIdentByType.get(typeRef);
      if (!id) throw new Error(`Missing enum ident for ${typeRef}`);
      return `enumT(${id})`;
    }
    if (kind === "message") {
      const id = msgIdentByType.get(typeRef);
      if (!id) throw new Error(`Missing message ident for ${typeRef}`);
      return id;
    }
    throw new Error(`Unexpected field kind: ${kind}`);
  }

  function formatField(f) {
    const props = [`no: ${f.no}`, `name: ${JSON.stringify(f.name)}`, `kind: ${JSON.stringify(f.kind)}`];
    if (f.kind === "map") {
      props.push(`K: ${f.K}`);
      const vT = formatTypeRef(f.V.kind, f.V.T);
      props.push(`V: { kind: ${JSON.stringify(f.V.kind)}, T: ${vT} }`);
    } else {
      props.push(`T: ${formatTypeRef(f.kind, f.T)}`);
    }
    if (f.oneof !== undefined) props.push(`oneof: ${JSON.stringify(f.oneof)}`);
    if (f.repeated) props.push("repeated: true");
    if (f.opt) props.push("opt: true");
    if (f.packed !== undefined) props.push(`packed: ${Boolean(f.packed)}`);
    if (f.jsonName !== undefined) props.push(`jsonName: ${JSON.stringify(f.jsonName)}`);
    return `{ ${props.join(", ")} }`;
  }

  const lines = [];
  lines.push("/**");
  lines.push(" * AUTO-GENERATED BY tools/extract-117-protos.mjs — DO NOT EDIT BY HAND.");
  lines.push(" * Self-contained @bufbuild/protobuf v1 descriptors extracted from Grok Bot 1.17.0:");
  for (const b of catalog.bundles) {
    lines.push(` *   - ${b.label} (sha256: ${b.sha256.slice(0, 16)}..., enums=${b.enumCount}, msgs=${b.messageCount}, svcs=${b.serviceCount})`);
  }
  lines.push(" */");
  lines.push('import {');
  lines.push('  Any as PbAny,');
  lines.push('  Duration as PbDuration,');
  lines.push('  Empty as PbEmpty,');
  lines.push('  FieldMask as PbFieldMask,');
  lines.push('  ListValue as PbListValue,');
  lines.push('  MethodIdempotency,');
  lines.push('  MethodKind,');
  lines.push('  NullValue as PbNullValue,');
  lines.push('  Struct as PbStruct,');
  lines.push('  Timestamp as PbTimestamp,');
  lines.push('  Value as PbValue,');
  lines.push('  createRegistry,');
  lines.push('  proto3,');
  lines.push('} from "@bufbuild/protobuf";');
  lines.push('import type {');
  lines.push('  AnyMessage,');
  lines.push('  EnumType,');
  lines.push('  EnumValueInfo,');
  lines.push('  IMessageTypeRegistry,');
  lines.push('  MessageType,');
  lines.push('  ServiceType,');
  lines.push('} from "@bufbuild/protobuf";');
  lines.push("");
  lines.push("export interface RawMapValueSpec {");
  lines.push('  readonly kind: "scalar" | "message" | "enum";');
  lines.push("  readonly T: unknown;");
  lines.push("}");
  lines.push("");
  lines.push("export interface RawFieldSpec {");
  lines.push("  readonly no: number;");
  lines.push("  readonly name: string;");
  lines.push('  readonly kind: "scalar" | "message" | "enum" | "map";');
  lines.push("  readonly T?: unknown;");
  lines.push("  readonly K?: number;");
  lines.push("  readonly V?: RawMapValueSpec;");
  lines.push("  readonly oneof?: string;");
  lines.push("  readonly repeated?: boolean;");
  lines.push("  readonly opt?: boolean;");
  lines.push("  readonly packed?: boolean;");
  lines.push("  readonly jsonName?: string;");
  lines.push("}");
  lines.push("");
  lines.push("export interface RpcMethodDescriptor {");
  lines.push("  readonly name: string;");
  lines.push("  readonly localName: string;");
  lines.push("  readonly serviceTypeName: string;");
  lines.push("  readonly I: MessageType<AnyMessage>;");
  lines.push("  readonly O: MessageType<AnyMessage>;");
  lines.push("  readonly kind: MethodKind;");
  lines.push("  readonly idempotency?: MethodIdempotency;");
  lines.push("}");
  lines.push("");
  lines.push("export interface ExtractedServiceDescriptor extends ServiceType {");
  lines.push("  readonly typeName: string;");
  lines.push("  readonly methods: Readonly<Record<string, RpcMethodDescriptor>>;");
  lines.push("}");
  lines.push("");
  lines.push("export type ProtoEnumObject = Readonly<Record<string, number | string>> & Readonly<Record<number, string>>;");
  lines.push("");
  lines.push("const registeredEnums: EnumType[] = [proto3.getEnumType(PbNullValue)];");
  lines.push("const registeredMessages: MessageType<AnyMessage>[] = [");
  lines.push("  PbAny, PbDuration, PbEmpty, PbFieldMask, PbListValue, PbStruct, PbTimestamp, PbValue,");
  lines.push("];");
  lines.push("const registeredServices: ExtractedServiceDescriptor[] = [];");
  lines.push("");
  lines.push("function defineEnum(typeName: string, values: readonly EnumValueInfo[]): ProtoEnumObject {");
  lines.push("  const enumObj = proto3.makeEnum(typeName, [...values]);");
  lines.push("  for (const v of values) {");
  lines.push("    if (!(v.name in enumObj)) {");
  lines.push("      Object.defineProperty(enumObj, v.name, { value: v.no, enumerable: false });");
  lines.push("    }");
  lines.push("  }");
  lines.push("  registeredEnums.push(proto3.getEnumType(enumObj));");
  lines.push("  return enumObj as unknown as ProtoEnumObject;");
  lines.push("}");
  lines.push("");
  lines.push("function enumT(enumObj: ProtoEnumObject | typeof PbNullValue): EnumType {");
  lines.push("  return proto3.getEnumType(enumObj as Parameters<typeof proto3.getEnumType>[0]);");
  lines.push("}");
  lines.push("");
  lines.push("function defineMessage(typeName: string, fields: () => readonly RawFieldSpec[]): MessageType<AnyMessage> {");
  lines.push("  const mt = proto3.makeMessageType(typeName, fields as unknown as Parameters<typeof proto3.makeMessageType>[1]);");
  lines.push("  registeredMessages.push(mt);");
  lines.push("  return mt;");
  lines.push("}");
  lines.push("");
  lines.push("function defineService(");
  lines.push("  typeName: string,");
  lines.push("  methods: Record<string, Omit<RpcMethodDescriptor, \"serviceTypeName\">>,");
  lines.push("): ExtractedServiceDescriptor {");
  lines.push("  const hydrated: Record<string, RpcMethodDescriptor> = {};");
  lines.push("  for (const [localName, m] of Object.entries(methods)) {");
  lines.push("    hydrated[localName] = { ...m, serviceTypeName: typeName };");
  lines.push("  }");
  lines.push("  const svc: ExtractedServiceDescriptor = { typeName, methods: hydrated };");
  lines.push("  registeredServices.push(svc);");
  lines.push("  return svc;");
  lines.push("}");
  lines.push("");

  // Emit Enums
  lines.push("// ============================================================================");
  lines.push(`// Extracted Enums (${sortedEnums.length})`);
  lines.push("// ============================================================================");
  for (const en of sortedEnums) {
    const ident = enumIdentByType.get(en.typeName);
    const vals = en.values
      .map((v) => `{ no: ${v.no}, name: ${JSON.stringify(v.name)}, localName: ${JSON.stringify(v.localName)} }`)
      .join(", ");
    lines.push(`export const ${ident}: ProtoEnumObject = defineEnum(${JSON.stringify(en.typeName)}, [${vals}]);`);
  }
  lines.push("");

  // Emit Messages
  lines.push("// ============================================================================");
  lines.push(`// Extracted Messages (${sortedMessages.length})`);
  lines.push("// ============================================================================");
  for (const msg of sortedMessages) {
    const ident = msgIdentByType.get(msg.typeName);
    if (msg.fields.length === 0) {
      lines.push(`export const ${ident}: MessageType<AnyMessage> = defineMessage(${JSON.stringify(msg.typeName)}, () => []);`);
    } else {
      const fStr = msg.fields.map(formatField).join(", ");
      lines.push(`export const ${ident}: MessageType<AnyMessage> = defineMessage(${JSON.stringify(msg.typeName)}, () => [${fStr}]);`);
    }
  }
  lines.push("");

  // Emit Services
  lines.push("// ============================================================================");
  lines.push(`// Extracted Services (${sortedServices.length})`);
  lines.push("// ============================================================================");
  let totalMethods = 0;
  const perServiceCounts = {};
  for (const svc of sortedServices) {
    const svcIdent = svcIdentByType.get(svc.typeName);
    const sortedMethods = [...svc.methods.values()].sort((a, b) => a.name.localeCompare(b.name));
    totalMethods += sortedMethods.length;
    perServiceCounts[svc.typeName] = sortedMethods.length;
    lines.push(`export const ${svcIdent}: ExtractedServiceDescriptor = defineService(${JSON.stringify(svc.typeName)}, {`);
    for (const m of sortedMethods) {
      const iIdent = msgIdentByType.get(m.I);
      const oIdent = msgIdentByType.get(m.O);
      if (!iIdent || !oIdent) {
        throw new Error(`Missing message ident for RPC ${svc.typeName}/${m.name}: I=${m.I}, O=${m.O}`);
      }
      const kindExpr =
        m.kind === 0
          ? "MethodKind.Unary"
          : m.kind === 1
            ? "MethodKind.ServerStreaming"
            : m.kind === 2
              ? "MethodKind.ClientStreaming"
              : "MethodKind.BiDiStreaming";
      const idemPart =
        m.idempotency === 1
          ? ", idempotency: MethodIdempotency.NoSideEffects"
          : m.idempotency === 2
            ? ", idempotency: MethodIdempotency.Idempotent"
            : "";
      const localKey = m.localName || lowerCamel(m.name);
      lines.push(
        `  ${JSON.stringify(localKey)}: { name: ${JSON.stringify(m.name)}, localName: ${JSON.stringify(localKey)}, I: ${iIdent}, O: ${oIdent}, kind: ${kindExpr}${idemPart} },`,
      );
    }
    lines.push("});");
  }
  lines.push("");

  // Emit Lookup Registries & Helper Functions
  lines.push("// ============================================================================");
  lines.push("// Lookup Tables, Type Registry & Pruned Read-Only Fallback Helpers");
  lines.push("// ============================================================================");
  lines.push("export const SCHEMA_EXTRACTION_STATS = {");
  lines.push(`  enumCount: ${sortedEnums.length},`);
  lines.push(`  messageCount: ${sortedMessages.length},`);
  lines.push(`  serviceCount: ${sortedServices.length},`);
  lines.push(`  rpcMethodCount: ${totalMethods},`);
  lines.push(`  serviceMethodCounts: ${JSON.stringify(perServiceCounts, null, 2).replace(/\n/g, "\n  ")},`);
  lines.push(`  bundles: ${JSON.stringify(catalog.bundles, null, 2).replace(/\n/g, "\n  ")},`);
  lines.push("} as const;");
  lines.push("");
  lines.push("const messageByTypeMap = new Map<string, MessageType<AnyMessage>>();");
  lines.push("const messageByShortMap = new Map<string, MessageType<AnyMessage>>();");
  lines.push("for (const mt of registeredMessages) {");
  lines.push("  messageByTypeMap.set(mt.typeName, mt);");
  lines.push('  if (mt.typeName.startsWith("aiserver.v1.")) {');
  lines.push('    const short = mt.typeName.slice("aiserver.v1.".length);');
  lines.push("    messageByShortMap.set(short, mt);");
  lines.push('    messageByShortMap.set(short.replace(/\\./g, "_"), mt);');
  lines.push("  }");
  lines.push("}");
  lines.push("for (const mt of registeredMessages) {");
  lines.push("  const dot = mt.typeName.lastIndexOf(\".\");");
  lines.push("  const leaf = dot === -1 ? mt.typeName : mt.typeName.slice(dot + 1);");
  lines.push("  if (!messageByShortMap.has(leaf)) messageByShortMap.set(leaf, mt);");
  lines.push("}");
  lines.push("");
  lines.push("const enumByTypeMap = new Map<string, EnumType>();");
  lines.push("const enumByShortMap = new Map<string, EnumType>();");
  lines.push("for (const et of registeredEnums) {");
  lines.push("  enumByTypeMap.set(et.typeName, et);");
  lines.push('  if (et.typeName.startsWith("aiserver.v1.")) {');
  lines.push('    const short = et.typeName.slice("aiserver.v1.".length);');
  lines.push("    enumByShortMap.set(short, et);");
  lines.push('    enumByShortMap.set(short.replace(/\\./g, "_"), et);');
  lines.push("  }");
  lines.push("}");
  lines.push("");
  lines.push("const serviceByTypeMap = new Map<string, ExtractedServiceDescriptor>();");
  lines.push("const serviceByShortMap = new Map<string, ExtractedServiceDescriptor>();");
  lines.push("const methodLookupMap = new Map<string, RpcMethodDescriptor>();");
  lines.push("for (const svc of registeredServices) {");
  lines.push("  serviceByTypeMap.set(svc.typeName, svc);");
  lines.push("  const dot = svc.typeName.lastIndexOf(\".\");");
  lines.push("  const shortSvc = dot === -1 ? svc.typeName : svc.typeName.slice(dot + 1);");
  lines.push("  serviceByShortMap.set(shortSvc, svc);");
  lines.push("  for (const m of Object.values(svc.methods)) {");
  lines.push("    methodLookupMap.set(`${svc.typeName}/${m.name}`, m);");
  lines.push("    methodLookupMap.set(`${svc.typeName}/${m.localName}`, m);");
  lines.push("    methodLookupMap.set(`${shortSvc}/${m.name}`, m);");
  lines.push("    methodLookupMap.set(`${shortSvc}/${m.localName}`, m);");
  lines.push("  }");
  lines.push("}");
  lines.push("");
  lines.push("export const AISERVER_V1_MESSAGES_BY_TYPE_NAME: ReadonlyMap<string, MessageType<AnyMessage>> = messageByTypeMap;");
  lines.push("export const AISERVER_V1_ENUMS_BY_TYPE_NAME: ReadonlyMap<string, EnumType> = enumByTypeMap;");
  lines.push("export const AISERVER_V1_SERVICES_BY_TYPE_NAME: ReadonlyMap<string, ExtractedServiceDescriptor> = serviceByTypeMap;");
  lines.push("");
  lines.push("let cachedTypeRegistry: IMessageTypeRegistry | undefined;");
  lines.push("export function getAiserverV1TypeRegistry(): IMessageTypeRegistry {");
  lines.push("  if (!cachedTypeRegistry) {");
  lines.push("    cachedTypeRegistry = createRegistry(...registeredMessages);");
  lines.push("  }");
  lines.push("  return cachedTypeRegistry;");
  lines.push("}");
  lines.push("");
  lines.push("export const AISERVER_V1_TYPE_REGISTRY: IMessageTypeRegistry = {");
  lines.push("  findMessage(typeName: string): MessageType<AnyMessage> | undefined {");
  lines.push("    return messageByTypeMap.get(typeName);");
  lines.push("  },");
  lines.push("};");
  lines.push("");
  lines.push("function normalizeServiceName(serviceFullName: string): string {");
  lines.push('  const trimmed = serviceFullName.trim().replace(/^\\/+|\\/+$/g, "");');
  lines.push("  const svc = serviceByTypeMap.get(trimmed) ?? serviceByShortMap.get(trimmed);");
  lines.push("  return svc ? svc.typeName : trimmed;");
  lines.push("}");
  lines.push("");
  lines.push("function normalizeMethodPascal(methodName: string): string {");
  lines.push('  const trimmed = methodName.trim().replace(/^\\/+|\\/+$/g, "");');
  lines.push("  return trimmed.length === 0 ? trimmed : trimmed.charAt(0).toUpperCase() + trimmed.slice(1);");
  lines.push("}");
  lines.push("");
  lines.push("export function parseConnectRpcPath(urlOrPathname: string): { serviceFullName: string; methodName: string } | undefined {");
  lines.push('  const qIdx = urlOrPathname.indexOf("?");');
  lines.push("  const pathname = qIdx === -1 ? urlOrPathname : urlOrPathname.slice(0, qIdx);");
  lines.push('  const match = /^\\/?([A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)+)\\/([A-Za-z0-9_]+)$/.exec(pathname);');
  lines.push("  if (!match) return undefined;");
  lines.push("  return { serviceFullName: match[1], methodName: match[2] };");
  lines.push("}");
  lines.push("");
  lines.push("export function lookupRpcMethod(serviceFullName: string, methodName: string): RpcMethodDescriptor | undefined {");
  lines.push('  const cleanSvc = serviceFullName.trim().replace(/^\\/+|\\/+$/g, "");');
  lines.push('  const cleanMethod = methodName.trim().replace(/^\\/+|\\/+$/g, "");');
  lines.push("  return (");
  lines.push("    methodLookupMap.get(`${cleanSvc}/${cleanMethod}`) ??");
  lines.push("    methodLookupMap.get(`${normalizeServiceName(cleanSvc)}/${normalizeMethodPascal(cleanMethod)}`)");
  lines.push("  );");
  lines.push("}");
  lines.push("");
  lines.push("export function lookupMessageType(typeNameOrShortName: string): MessageType<AnyMessage> | undefined {");
  lines.push("  return messageByTypeMap.get(typeNameOrShortName) ?? messageByShortMap.get(typeNameOrShortName);");
  lines.push("}");
  lines.push("");
  lines.push("export function lookupEnumType(typeNameOrShortName: string): EnumType | undefined {");
  lines.push("  return enumByTypeMap.get(typeNameOrShortName) ?? enumByShortMap.get(typeNameOrShortName);");
  lines.push("}");
  lines.push("");
  lines.push("/**");
  lines.push(" * Identifies unary read-only GetGrokBot* / ListGrokBot* / ListMyGrokBot* RPCs on aiserver.v1.GrokBotService");
  lines.push(" * that can safely return an empty proto3 message ({} / Uint8Array(0)) when pruned or unimplemented,");
  lines.push(" * preventing Unimplemented error banners on unused 1.17.0 UI settings/detail tabs.");
  lines.push(" */");
  lines.push("export function isPrunedReadOnlyRpc(");
  lines.push("  serviceFullName: string,");
  lines.push("  methodName: string,");
  lines.push("  implementedMethods?: ReadonlySet<string>,");
  lines.push("): boolean {");
  lines.push("  const svcName = normalizeServiceName(serviceFullName);");
  lines.push('  if (svcName !== "aiserver.v1.GrokBotService") return false;');
  lines.push("  const pascalMethod = normalizeMethodPascal(methodName);");
  lines.push("  if (!/^(?:Get|List)(?:My)?GrokBot[A-Z0-9_]/.test(pascalMethod)) return false;");
  lines.push("  if (implementedMethods && (implementedMethods.has(pascalMethod) || implementedMethods.has(`${svcName}/${pascalMethod}`))) {");
  lines.push("    return false;");
  lines.push("  }");
  lines.push("  const desc = lookupRpcMethod(svcName, pascalMethod);");
  lines.push("  if (desc && desc.kind !== MethodKind.Unary) return false;");
  lines.push("  return true;");
  lines.push("}");
  lines.push("");
  lines.push("export const AiserverV1Proto = {");
  lines.push("  stats: SCHEMA_EXTRACTION_STATS,");
  lines.push("  messages: AISERVER_V1_MESSAGES_BY_TYPE_NAME,");
  lines.push("  enums: AISERVER_V1_ENUMS_BY_TYPE_NAME,");
  lines.push("  services: AISERVER_V1_SERVICES_BY_TYPE_NAME,");
  lines.push("  registry: AISERVER_V1_TYPE_REGISTRY,");
  lines.push("  getFullRegistry: getAiserverV1TypeRegistry,");
  lines.push("  lookupRpcMethod,");
  lines.push("  parseConnectRpcPath,");
  lines.push("  lookupMessageType,");
  lines.push("  lookupEnumType,");
  lines.push("  isPrunedReadOnlyRpc,");
  for (const svc of sortedServices) {
    lines.push(`  ${svcIdentByType.get(svc.typeName)},`);
  }
  lines.push("} as const;");
  lines.push("");

  return lines.join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  };
  const asarDistDir = getArg("--asar-dist") ?? process.env.ASAR_117_DIST_DIR ?? DEFAULT_ASAR_117_DIST_DIR;
  const outPath = path.resolve(getArg("--out") ?? DEFAULT_OUTPUT_TS_PATH);

  const t0 = Date.now();
  const catalog = extract117ProtoCatalog(asarDistDir);
  const tsSource = generateDescriptorsSource(catalog);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, tsSource, "utf8");
  const elapsed = Date.now() - t0;

  let rpcCount = 0;
  for (const svc of catalog.services.values()) rpcCount += svc.methods.size;
  console.log(
    `Extracted ${catalog.enums.size} enums, ${catalog.messages.size} messages, ${catalog.services.size} services (${rpcCount} RPCs) -> ${outPath} in ${elapsed}ms`,
  );
}
