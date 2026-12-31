#!/usr/bin/env node
/**
 * Pack CLI, zero dependencies:
 *   node packages/packs/src/cli.ts validate <pack-dir|manifest.json> [--json]
 *   node packages/packs/src/cli.ts install <pack-dir|manifest.json> [--dir <install-dir>] [--force]
 *   node packages/packs/src/cli.ts list [--dir <install-dir>] [--json]
 *   node packages/packs/src/cli.ts new <id> [--kind recipe|grade|caption-style|genre]
 *                                           [--name "My Pack"] [--author you] [--out <dir>] [--force]
 */
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PackKind } from "./types.ts";
import {
  createPack, defaultInstallDir, installPack, listInstalledPacks,
  PackSdkError, validatePackPath, PACK_KINDS,
} from "./sdk.ts";

export const CLI_HELP = `10xeditor packs — validate, install, list and scaffold packs

Usage:
  cli.ts validate <pack-dir|manifest.json> [--json]
  cli.ts install <pack-dir|manifest.json> [--dir <install-dir>] [--force]
  cli.ts list [--dir <install-dir>] [--json]
  cli.ts new <id> [--kind ${PACK_KINDS.join("|")}] [--name "My Pack"]
                  [--author <name>] [--out <dir>] [--force]
  cli.ts --help

Install dir defaults to ~/.10xeditor/packs (override with --dir or TENX_PACKS_DIR).
Packs are declarative: installing copies files, it never runs pack code.`;

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

interface ParsedArgs {
  command?: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set(["dir", "kind", "name", "author", "out"]);
const BOOL_FLAGS = new Set(["json", "force", "help"]);

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (VALUE_FLAGS.has(name)) {
        const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
        // A following option is not a value: `install --dir --force <pack>`
        // must fail loudly instead of installing into a "--force" directory.
        // Values that really start with dashes can use the --flag=value form.
        if (value === undefined || (eq < 0 && value.startsWith("--"))) {
          throw new PackSdkError("bad_args", `--${name} needs a value`);
        }
        flags[name] = value;
      } else if (BOOL_FLAGS.has(name)) {
        flags[name] = true;
      } else {
        throw new PackSdkError("bad_args", `unknown flag --${name} (see --help)`);
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (!command) {
      command = arg;
    } else {
      positional.push(arg);
    }
  }
  return { command, positional, flags };
}

export async function runCli(argv: string[], io: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
}): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseCliArgs(argv);
  } catch (e) {
    io.stderr(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const { command, positional, flags } = args;
  if (flags.help || !command || command === "help") {
    io.stdout(CLI_HELP);
    return flags.help || command === "help" ? 0 : 2;
  }
  const installDir = typeof flags.dir === "string" ? resolve(flags.dir) : defaultInstallDir();
  try {
    switch (command) {
      case "validate": {
        if (positional.length !== 1) throw new PackSdkError("bad_args", "validate needs exactly one pack path");
        const result = await validatePackPath(positional[0]);
        if (flags.json) {
          io.stdout(JSON.stringify({ ok: result.ok, pack: result.pack ?? null, issues: result.issues, manifestPath: result.manifestPath ?? null }, null, 2));
        } else if (result.ok && result.pack) {
          io.stdout(`ok: ${result.pack.id}@${result.pack.version} (${result.pack.kind}) — ${result.pack.name}`);
          for (const issue of result.issues) io.stdout(`  ${issue.severity}: ${issue.path}: ${issue.message}`);
        } else {
          io.stderr(`invalid pack: ${positional[0]}`);
          for (const issue of result.issues) io.stderr(`  ${issue.severity}: ${issue.path}: ${issue.message}`);
        }
        return result.ok ? 0 : 1;
      }
      case "install": {
        if (positional.length !== 1) throw new PackSdkError("bad_args", "install needs exactly one pack path");
        const installed = await installPack(positional[0], { installDir, force: flags.force === true });
        io.stdout(`installed ${installed.pack.id}@${installed.pack.version} (${installed.pack.kind}) -> ${installed.path}`);
        return 0;
      }
      case "list": {
        if (positional.length !== 0) throw new PackSdkError("bad_args", "list takes no positional arguments (use --dir <install-dir>)");
        const result = await listInstalledPacks(installDir);
        if (flags.json) {
          io.stdout(JSON.stringify({
            installDir: result.installDir,
            packs: result.packs.map((p) => ({ id: p.pack.id, name: p.pack.name, version: p.pack.version, kind: p.pack.kind, path: p.path })),
            errors: result.errors,
          }, null, 2));
        } else {
          io.stdout(`installed packs in ${result.installDir}:`);
          if (result.packs.length === 0) io.stdout("  (none)");
          for (const p of result.packs) io.stdout(`  ${p.pack.id}@${p.pack.version} (${p.pack.kind}) — ${p.pack.name}`);
          for (const error of result.errors) {
            io.stderr(`  broken: ${error.file}: ${error.issues.map((i) => i.message).join("; ")}`);
          }
        }
        return result.errors.length > 0 ? 1 : 0;
      }
      case "new": {
        if (positional.length !== 1) throw new PackSdkError("bad_args", "new needs exactly one pack id (kebab-case)");
        const id = positional[0];
        const out = typeof flags.out === "string" ? resolve(flags.out) : join(process.cwd(), id);
        const created = await createPack(out, {
          id,
          kind: (typeof flags.kind === "string" ? flags.kind : "recipe") as PackKind,
          name: typeof flags.name === "string" ? flags.name : undefined,
          author: typeof flags.author === "string" ? flags.author : undefined,
          force: flags.force === true,
        });
        io.stdout(`created ${created.pack.kind} pack "${created.pack.id}" at ${created.path}`);
        for (const file of created.files) io.stdout(`  ${file}`);
        io.stdout(`next: edit pack.json + README.md, then: cli.ts validate ${created.path}`);
        return 0;
      }
      default:
        io.stderr(`unknown command "${command}" (see --help)`);
        return 2;
    }
  } catch (e) {
    io.stderr(e instanceof Error ? e.message : String(e));
    return e instanceof PackSdkError && e.code === "bad_args" ? 2 : 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  process.exitCode = await runCli(process.argv.slice(2));
}
