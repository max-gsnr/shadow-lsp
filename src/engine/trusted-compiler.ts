import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { parseDiagnostics, publicError } from "./checks.ts";

const libraryFiles = new Map<string, ts.SourceFile>();
type VersionedSource = ts.SourceFile & { version: string };

function format(diagnostics: readonly ts.Diagnostic[], cwd: string) {
  const formatted = ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: (name) => ts.sys.useCaseSensitiveFileNames ? name : name.toLowerCase(),
    getCurrentDirectory: () => cwd,
    getNewLine: () => "\n",
  });
  return parseDiagnostics(formatted).map((item) => ({
    ...item, file: publicError(item.file), message: publicError(item.message, cwd),
  }));
}

function compilerHost(cwd: string, parsed: ts.ParsedCommandLine) {
  const host = ts.createCompilerHost(parsed.options);
  host.getCurrentDirectory = () => cwd;
  const libDirectory = dirname(ts.getDefaultLibFilePath(parsed.options));
  const getSourceFile = host.getSourceFile;
  host.getSourceFile = (path, options, onError, fresh) => {
    if (fresh || dirname(path) !== libDirectory) return getSourceFile(path, options, onError, fresh);
    const name = relative(libDirectory, path);
    if (!/^lib(?:\.[\w.-]+)?\.d\.ts$/.test(name)) return getSourceFile(path, options, onError, fresh);
    const key = path + ":" + (typeof options === "number" ? options : options.languageVersion + ":" + options.impliedNodeFormat);
    const previous = libraryFiles.get(key);
    if (previous) return previous;
    const source = getSourceFile(path, options, onError, fresh);
    if (source) libraryFiles.set(key, source);
    return source;
  };
  return host;
}

function compile(parsed: ts.ParsedCommandLine, host: ts.CompilerHost, oldProgram?: ts.Program) {
  return ts.createProgram({
    rootNames: parsed.fileNames, options: parsed.options, projectReferences: parsed.projectReferences,
    configFileParsingDiagnostics: parsed.errors, host, oldProgram,
  });
}

export function diagnoseTrusted(cwd: string) {
  const configPath = join(cwd, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) return format([config.error], cwd);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, cwd, { noEmit: true }, configPath);
  return format(ts.getPreEmitDiagnostics(compile(parsed, compilerHost(cwd, parsed))), cwd);
}

export function virtualCompiler(cwd: string, files: ReadonlyMap<string, string>, sourcePath: string, incremental: boolean) {
  const absoluteFiles = new Map([...files].map(([path, text]) => [resolve(cwd, path), text]));
  const sourceFile = resolve(cwd, sourcePath);
  const configPath = resolve(cwd, "tsconfig.json");
  const read = (path: string) => absoluteFiles.get(resolve(path)) ?? ts.sys.readFile(path);
  const config = ts.readConfigFile(configPath, read);
  if (config.error) return;
  const parsed = ts.parseJsonConfigFileContent(config.config, { ...ts.sys, readFile: read }, cwd, { noEmit: true }, configPath);
  if (parsed.errors.length || parsed.projectReferences?.length || parsed.fileNames.length !== 1 || resolve(parsed.fileNames[0]) !== sourceFile) return;

  const programs = new Map<string, { program: ts.Program; source: ts.SourceFile }>();
  let builder: ts.SemanticDiagnosticsBuilderProgram | undefined;
  return (id: string, content: string) => {
    const host = compilerHost(cwd, parsed);
    const getSourceFile = host.getSourceFile;
    const old = programs.get(id);
    host.readFile = (path) => resolve(path) === sourceFile ? content : read(path);
    host.getSourceFile = (path, options, onError, fresh) => {
      if (resolve(path) !== sourceFile) {
        const source = getSourceFile(path, options, onError, fresh) as VersionedSource | undefined;
        if (incremental && source && source.version === undefined) source.version = source.text;
        return source;
      }
      if (!fresh && old?.source.text === content) return old.source;
      return Object.assign(ts.createSourceFile(path, content, options), { version: content });
    };
    const program = compile(parsed, host, incremental ? builder?.getProgram() : old?.program);
    const source = program.getSourceFile(parsed.fileNames[0]);
    if (source) programs.set(id, { program, source });
    if (incremental) {
      builder = ts.createSemanticDiagnosticsBuilderProgram(program, host, builder, parsed.errors);
      return format(ts.sortAndDeduplicateDiagnostics([
        ...builder.getConfigFileParsingDiagnostics(), ...builder.getOptionsDiagnostics(),
        ...builder.getSyntacticDiagnostics(), ...builder.getGlobalDiagnostics(), ...builder.getSemanticDiagnostics(),
      ]), cwd);
    }
    return format(ts.getPreEmitDiagnostics(program), cwd);
  };
}
