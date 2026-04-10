#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
// ─── Schemas ───────────────────────────────────────────────
const PastelUiAuditSchema = z.object({
  screen_name: z.string().describe("Compose screen name to audit"),
  color_file: z.string().optional().describe("Path to theme color file (e.g. ui/theme/Color.kt)"),
  tokens_file: z.string().optional().describe("Path to design tokens file (e.g. ui/theme/Tokens.kt)"),
  components_dir: z.string().optional().describe("Reusable components directory (e.g. ui/components/)"),
  visual_reference_url: z.string().optional().describe("URL to reference mockup"),
  focus_area: z.string().optional().describe("Focus area: spacing, colors, typography, shadows, accessibility"),
});
const WorkManagerTraceSchema = z.object({
  window_start: z.string().describe("Window start time (HH:mm)"),
  window_end: z.string().describe("Window end time (HH:mm)"),
  interval_minutes: z.number().describe("Interval in minutes"),
  scheduler_file: z.string().optional().describe("Path to WorkScheduler (e.g. work/WorkScheduler.kt)"),
  workers: z.array(z.string()).optional().describe("Worker class names involved"),
});
const ComposeDecomposeSchema = z.object({
  file_path: z.string().describe("Path of the Compose file to decompose"),
  max_lines: z.number().optional().describe("Max lines per sub-composable (default 150)"),
  target_dir: z.string().optional().describe("Target dir for extracted components (e.g. components/)"),
});
const NotifDebugSchema = z.object({
  notification_mode: z.string().describe("Mode: adaptive, fixed, quiet, or custom"),
  symptom: z.string().optional().describe("Symptom: not_showing, no_sound, duplicated, delayed"),
  relevant_files: z.array(z.string()).optional().describe("Project files involved in notifications"),
});
const AdbCommandSchema = z.object({
  command: z.string().describe("adb subcommand (e.g. devices, shell dumpsys notification, shell pm list packages)"),
});
const AdbScreenshotSchema = z.object({
  output_path: z.string().describe("Local path to save the PNG screenshot"),
});
const AdbInstallSchema = z.object({
  apk_path: z.string().describe("Path to the APK to install"),
});
const AdbLogcatSchema = z.object({
  tag: z.string().optional().describe("Filter by tag (e.g. WorkScheduler, MyApp)"),
  lines: z.number().optional().describe("Number of lines (default 50)"),
});
const AdbDeepLinkSchema = z.object({
  uri: z.string().describe("Deep link URI to launch (e.g. myapp://home, https://example.com/path)"),
  package_name: z.string().optional().describe("Target package name (e.g. com.example.myapp)"),
});
const AdbClearDataSchema = z.object({
  package_name: z.string().describe("Package name to clear data for (e.g. com.example.myapp)"),
});
const GradleTaskSchema = z.object({
  task: z.string().describe("Gradle task to run (e.g. assembleDebug, lintDebug, clean, dependencies)"),
  project_dir: z.string().describe("Absolute path to the Android project root (where gradlew lives)"),
  args: z.string().optional().describe("Extra arguments (e.g. --console=plain --stacktrace)"),
});
const VisualDiffSchema = z.object({
  baseline: z.string().describe("Path to baseline PNG (reference)"),
  current: z.string().describe("Path to current PNG"),
  output: z.string().optional().describe("Path to save diff PNG"),
  threshold: z.number().optional().describe("Per-pixel difference threshold (0-1, default 0.1)"),
});
const FigmaTokensSchema = z.object({
  file_key: z.string().describe("Figma file key (from the file URL)"),
  api_key: z.string().describe("Figma Personal Access Token"),
  node_ids: z.string().optional().describe("Specific node IDs (comma-separated)"),
});
// ─── Helpers ───────────────────────────────────────────────
function runCmd(cmd: string, timeout = 15000): string {
  try {
    return execSync(cmd, { encoding: "utf-8", timeout }).trim();
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message.split("\n").slice(0, 3).join("\n") : "unknown error";
    return `Error: ${msg}`;
  }
}
function runAdb(args: string): string {
  return runCmd(`adb ${args}`);
}
async function fetchFigmaStyles(fileKey: string, apiKey: string, nodeIds?: string): Promise<string> {
  const base = `https://api.figma.com/v1/files/${fileKey}`;
  const url = nodeIds ? `${base}/nodes?ids=${nodeIds}` : base;
  const res = await fetch(url, { headers: { "X-Figma-Token": apiKey } });
  if (!res.ok) return `Figma API error: ${res.status} ${res.statusText}`;
  const data = (await res.json()) as any;
  const styles: { colors: Record<string, string>; fonts: string[] } = { colors: {}, fonts: [] };
  const seenFonts = new Set<string>();
  function walk(node: any) {
    if (node.fills) {
      for (const fill of node.fills) {
        if (fill.type === "SOLID" && fill.color) {
          const c = fill.color;
          const hex = "#" + [c.r, c.g, c.b]
            .map((v: number) => Math.round(v * 255).toString(16).padStart(2, "0"))
            .join("");
          styles.colors[node.name || "unnamed"] = hex;
        }
      }
    }
    if (node.style?.fontFamily && !seenFonts.has(node.style.fontFamily)) {
      seenFonts.add(node.style.fontFamily);
      styles.fonts.push(`${node.style.fontFamily} ${node.style.fontWeight ?? ""} ${node.style.fontSize ?? ""}`.trim());
    }
    if (node.children) for (const child of node.children) walk(child);
  }
  if (data.nodes) {
    for (const id of Object.keys(data.nodes)) walk(data.nodes[id].document);
  } else if (data.document) {
    walk(data.document);
  }
  return JSON.stringify(styles, null, 2);
}
// ─── Server ────────────────────────────────────────────────
const server = new Server(
  { name: "android-dev-tools-mcp", version: "1.0.0" },
  { capabilities: { tools: {}, prompts: {} } }
);
// ─── Tools ─────────────────────────────────────────────────
const allTools = [
  // Skills (reusable knowledge for Android/Compose projects)
  { name: "pastel-ui-audit", description: "Audit a Compose screen against soft/pastel design: colors, spacing, shadows, typography, components, accessibility", inputSchema: PastelUiAuditSchema },
  { name: "workmanager-reminder-trace", description: "Trace full WorkManager scheduling path for a time window", inputSchema: WorkManagerTraceSchema },
  { name: "compose-screen-decompose", description: "Propose sub-composable extraction strategy for a large Compose screen", inputSchema: ComposeDecomposeSchema },
  { name: "notification-debug-check", description: "Android notification debugging checklist by symptom and mode", inputSchema: NotifDebugSchema },
  // ADB
  { name: "adb-command", description: "Run arbitrary adb command on connected device/emulator", inputSchema: AdbCommandSchema },
  { name: "adb-screenshot", description: "Capture device/emulator screen and save as PNG", inputSchema: AdbScreenshotSchema },
  { name: "adb-install", description: "Install APK on device/emulator via adb", inputSchema: AdbInstallSchema },
  { name: "adb-logcat", description: "Read logcat filtered by tag and line count", inputSchema: AdbLogcatSchema },
  { name: "adb-deep-link", description: "Launch a deep link / intent URI on the connected device", inputSchema: AdbDeepLinkSchema },
  { name: "adb-clear-data", description: "Clear app data (like a fresh install) for a package", inputSchema: AdbClearDataSchema },
  // Build
  { name: "gradle-task", description: "Run a Gradle task (assembleDebug, lintDebug, clean, dependencies, etc.)", inputSchema: GradleTaskSchema },
  // Support
  { name: "visual-diff", description: "Compare 2 PNGs pixel-by-pixel (pixelmatch), output diff image and percentage", inputSchema: VisualDiffSchema },
  { name: "figma-fetch-tokens", description: "Extract colors and typography from a Figma file via REST API", inputSchema: FigmaTokensSchema },
];
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: allTools.map((t) => ({ ...t, inputSchema: t.inputSchema.strict() })),
}));
server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [{
    name: "pastel-design-check",
    description: "Audit a Compose screen for pastel design consistency (reusable prompt)",
    arguments: [
      { name: "screen_name", description: "Screen name", required: true },
      { name: "color_file", description: "Theme color file path", required: false },
    ],
  }],
}));
// ─── Call Tool ──────────────────────────────────────────────
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const a = args as Record<string, any>;
  switch (name) {
    case "pastel-ui-audit": {
      const p = PastelUiAuditSchema.parse(a);
      const colorFile = p.color_file || "ui/theme/Color.kt";
      const tokensFile = p.tokens_file || "ui/theme/Tokens.kt";
      const componentsDir = p.components_dir || "ui/components/";
      const focus = p.focus_area ? `\nFocus: ${p.focus_area}` : "";
      const ref = p.visual_reference_url ? `\nVisual ref: ${p.visual_reference_url}` : "";
      return { content: [{ type: "text", text: `# Pastel Audit: ${p.screen_name}${focus}${ref}\n\n## Checklist\n- [ ] Colors: verify against ${colorFile}\n- [ ] Spacing/Tokens: verify against ${tokensFile}\n- [ ] Shadows: soft elevation (2-6dp), no hard borders\n- [ ] Typography: Material3 type scale, light weights\n- [ ] Reusable components: ${componentsDir}\n- [ ] Animations: smooth transitions (300-500ms)\n- [ ] Accessibility: WCAG AA contrast, touch targets >=48dp\n- [ ] Rounded corners: 12-20dp on cards\n- [ ] Gradients: soft, max 2 colors\n\n## Files to review\n- ${colorFile}\n- ${tokensFile}\n- ${componentsDir}` }] };
    }
    case "workmanager-reminder-trace": {
      const p = WorkManagerTraceSchema.parse(a);
      const scheduler = p.scheduler_file || "work/WorkScheduler.kt";
      const workers = p.workers?.join(", ") || "HydrationWorker, StretchWorker";
      return { content: [{ type: "text", text: `# WorkManager Trace\n\nWindow: ${p.window_start}–${p.window_end} | Interval: ${p.interval_minutes}min\n\n## Scheduling path\n1. ${scheduler} → enqueue with window\n2. DailySchedulerWorker → slot calculation\n3. Workers: ${workers} → dispatch\n4. ReminderExecutor → final notification\n\n## Validations\n- [ ] Timing calculation (NotificationTimingCalculator)\n- [ ] Adaptive interval (AdaptiveIntervalCalculator)\n- [ ] Work tags/unique names (no duplicates, correct cancel)\n- [ ] Cleanup at window end\n- [ ] Exact alarms permission (Android 12+)\n- [ ] Boot receiver for re-schedule after reboot\n\n## Common failure points\n- Doze mode: use setExact or expedited work\n- Battery optimization: verify whitelist\n- Work uniqueness: ExistingWorkPolicy.REPLACE vs KEEP` }] };
    }
    case "compose-screen-decompose": {
      const p = ComposeDecomposeSchema.parse(a);
      const maxLines = p.max_lines || 150;
      const targetDir = p.target_dir || "components/";
      return { content: [{ type: "text", text: `# Decomposition: ${p.file_path}\n\nLimit: ${maxLines} lines per sub-composable\nTarget: ${targetDir}\n\n## Strategy\n1. Identify independent logical blocks (cards, headers, forms, lists)\n2. Extract each block to ${targetDir}<DescriptiveName>.kt\n3. State hoisting: lift state to parent, pass as parameters\n4. Modifier as last parameter with default Modifier\n5. Callback lambdas at end of signature\n6. Minimal @Preview per extracted component\n\n## Rules\n- One composable = one visual responsibility\n- Don't pass ViewModel to children → only state + callbacks\n- If a block has >3 state params, create a data class\n- Use remember/derivedStateOf where appropriate\n- Descriptive names: not "Section1", use "WeeklyProgressCard"` }] };
    }
    case "notification-debug-check": {
      const p = NotifDebugSchema.parse(a);
      const files = p.relevant_files?.join(", ") || "Notifications.kt, ReminderExecutor.kt, Workers, Manifest, BootReceiver";
      const symptomGuide: Record<string, string> = {
        not_showing: "→ Check: POST_NOTIFICATIONS permission, channel created, importance >= DEFAULT, worker logcat tag",
        no_aparece: "→ Check: POST_NOTIFICATIONS permission, channel created, importance >= DEFAULT, worker logcat tag",
        no_sound: "→ Check: importance >= HIGH, DND not active, valid sound URI, channel not silenced by user",
        no_suena: "→ Check: importance >= HIGH, DND not active, valid sound URI, channel not silenced by user",
        duplicated: "→ Check: work unique names, ExistingWorkPolicy, fixed vs dynamic notification ID",
        duplicada: "→ Check: work unique names, ExistingWorkPolicy, fixed vs dynamic notification ID",
        delayed: "→ Check: exact alarms, Doze/battery optimization, window timing calculation",
        retrasada: "→ Check: exact alarms, Doze/battery optimization, window timing calculation",
      };
      const guide = p.symptom ? (symptomGuide[p.symptom] || `→ Uncatalogued symptom: check logcat`) : "→ No specific symptom: general review";
      return { content: [{ type: "text", text: `# Notification Debug\n\nMode: ${p.notification_mode} | Symptom: ${p.symptom || "general"}\n\n## Diagnosis\n${guide}\n\n## Files involved\n${files}\n\n## General checklist\n- [ ] Notification channel created and not deleted/silenced\n- [ ] POST_NOTIFICATIONS permission (Android 13+)\n- [ ] SCHEDULE_EXACT_ALARM (Android 12+)\n- [ ] Worker enqueued correctly (logcat)\n- [ ] NotificationManager.notify() called with correct ID\n- [ ] PendingIntent with FLAG_IMMUTABLE (Android 12+)\n- [ ] Boot receiver registered in Manifest\n- [ ] No silent crash in Worker (try-catch with log)` }] };
    }
    case "adb-command": {
      return { content: [{ type: "text", text: runAdb(AdbCommandSchema.parse(a).command) }] };
    }
    case "adb-screenshot": {
      const p = AdbScreenshotSchema.parse(a);
      const dir = dirname(p.output_path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      runAdb("shell screencap -p /sdcard/mcp_screenshot.png");
      runAdb(`pull /sdcard/mcp_screenshot.png "${p.output_path}"`);
      runAdb("shell rm /sdcard/mcp_screenshot.png");
      return { content: [{ type: "text", text: existsSync(p.output_path) ? `Screenshot saved: ${p.output_path}` : "Error: could not capture. Device connected? (adb devices)" }] };
    }
    case "adb-install": {
      const p = AdbInstallSchema.parse(a);
      if (!existsSync(p.apk_path)) return { content: [{ type: "text", text: `APK not found: ${p.apk_path}` }], isError: true };
      return { content: [{ type: "text", text: runAdb(`install -r "${p.apk_path}"`) }] };
    }
    case "adb-logcat": {
      const p = AdbLogcatSchema.parse(a);
      const filter = p.tag ? `-s ${p.tag}` : "";
      return { content: [{ type: "text", text: runAdb(`logcat -d ${filter} -t ${p.lines || 50}`) }] };
    }
    case "adb-deep-link": {
      const p = AdbDeepLinkSchema.parse(a);
      const pkg = p.package_name ? ` -n ${p.package_name}/.MainActivity` : "";
      return { content: [{ type: "text", text: runAdb(`shell am start -a android.intent.action.VIEW -d "${p.uri}"${pkg}`) }] };
    }
    case "adb-clear-data": {
      const p = AdbClearDataSchema.parse(a);
      return { content: [{ type: "text", text: runAdb(`shell pm clear ${p.package_name}`) }] };
    }
    case "gradle-task": {
      const p = GradleTaskSchema.parse(a);
      const isWin = process.platform === "win32";
      const gradlew = isWin ? "gradlew.bat" : "./gradlew";
      const extra = p.args ? ` ${p.args}` : " --console=plain";
      const cmd = `cd "${p.project_dir}" && ${gradlew} ${p.task}${extra}`;
      return { content: [{ type: "text", text: runCmd(cmd, 120000) }] };
    }
    case "visual-diff": {
      const p = VisualDiffSchema.parse(a);
      if (!existsSync(p.baseline)) return { content: [{ type: "text", text: `Baseline not found: ${p.baseline}` }], isError: true };
      if (!existsSync(p.current)) return { content: [{ type: "text", text: `Current not found: ${p.current}` }], isError: true };
      try {
        const { PNG } = await import("pngjs");
        const pixelmatch = (await import("pixelmatch")).default;
        const img1 = PNG.sync.read(readFileSync(p.baseline));
        const img2 = PNG.sync.read(readFileSync(p.current));
        const { width, height } = img1;
        const diff = new PNG({ width, height });
        const n = pixelmatch(img1.data, img2.data, diff.data, width, height, { threshold: p.threshold ?? 0.1 });
        const total = width * height;
        const pct = ((n / total) * 100).toFixed(2);
        if (p.output) {
          const outDir = dirname(p.output);
          if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
          writeFileSync(p.output, PNG.sync.write(diff));
        }
        return { content: [{ type: "text", text: `# Visual Diff\n\n${basename(p.baseline)} vs ${basename(p.current)}\nResolution: ${width}x${height}\nDifferent pixels: ${n}/${total} (${pct}%)\n${p.output ? `Diff image: ${p.output}` : ""}\n\nResult: ${Number(pct) < 1 ? "✅ Minimal difference" : Number(pct) < 5 ? "⚠️ Changes detected" : "❌ Significant difference"}` }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text", text: `Error visual-diff: ${msg}` }], isError: true };
      }
    }
    case "figma-fetch-tokens": {
      const p = FigmaTokensSchema.parse(a);
      try {
        const tokens = await fetchFigmaStyles(p.file_key, p.api_key, p.node_ids);
        return { content: [{ type: "text", text: `# Figma Tokens\n\n\`\`\`json\n${tokens}\n\`\`\`` }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text", text: `Error Figma: ${msg}` }], isError: true };
      }
    }
    default:
      return { content: [{ type: "text", text: `Tool "${name}" does not exist in this server` }], isError: true };
  }
});
server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name === "pastel-design-check") {
    const s = (args?.screen_name as string) || "Screen";
    const colorFile = (args?.color_file as string) || "ui/theme/Color.kt";
    return {
      description: `Audit ${s} for pastel design consistency`,
      arguments: [],
      messages: [{
        role: "user" as const,
        content: { type: "text" as const, text: `Review the screen ${s} against the color file ${colorFile} and the project reusable components. What doesn't match a soft pastel design?` },
      }],
    };
  }
  return { description: "Prompt not found", arguments: [], messages: [] };
});
// ─── Start ─────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);