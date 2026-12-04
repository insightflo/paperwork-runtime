import pc from "picocolors";

const PAPERWORK_ART = [
  "██████╗  █████╗ ██████╗ ███████╗██████╗ ██╗    ██╗ ██████╗ ██████╗ ██╗  ██╗",
  "██╔══██╗██╔══██╗██╔══██╗██╔════╝██╔══██╗██║    ██║██╔═══██╗██╔══██╗██║ ██╔╝",
  "██████╔╝███████║██████╔╝█████╗  ██████╔╝██║ █╗ ██║██║   ██║██████╔╝█████╔╝ ",
  "██╔═══╝ ██╔══██║██╔═══╝ ██╔══╝  ██╔══██╗██║███╗██║██║   ██║██╔══██╗██╔═██╗ ",
  "██║     ██║  ██║██║     ███████╗██║  ██║╚███╔███╔╝╚██████╔╝██║  ██║██║  ██╗",
  "╚═╝     ╚═╝  ╚═╝╚═╝     ╚══════╝╚═╝  ╚═╝ ╚══╝╚══╝  ╚═════╝ ╚═╝  ╚═╝╚═╝  ╚═╝",
] as const;

const TAGLINE = "Open-source orchestration for zero-human companies";

export function printPaperworkCliBanner(): void {
  const lines = [
    "",
    ...PAPERWORK_ART.map((line) => pc.cyan(line)),
    pc.blue("  ───────────────────────────────────────────────────────"),
    pc.bold(pc.white(`  ${TAGLINE}`)),
    "",
  ];

  console.log(lines.join("\n"));
}

export const printPaperclipCliBanner = printPaperworkCliBanner;
