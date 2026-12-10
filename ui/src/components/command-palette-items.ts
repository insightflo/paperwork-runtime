import {
  BookOpen,
  Bot,
  Boxes,
  Brain,
  CalendarClock,
  CircleDot,
  Cpu,
  DollarSign,
  Hexagon,
  History,
  Inbox,
  Keyboard,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Network,
  PanelLeft,
  PanelRight,
  Plus,
  Rocket,
  Settings,
  ShieldCheck,
  SquarePen,
  SunMoon,
  UserRoundCheck,
  Workflow,
  type LucideIcon,
} from "lucide-react";

export const COMMAND_PALETTE_SEARCH_DEBOUNCE_MS = 200;
export const PAPERWORK_INSPECTOR_TOGGLE_EVENT = "paperwork:toggle-inspector";

export type CreateActionId = "mission" | "issue" | "agent" | "project";

export interface CommandPaletteCreateAction {
  id: CreateActionId;
  label: string;
  icon: LucideIcon;
  iconClassName?: string;
  shortcut?: string;
  keywords?: readonly string[];
}

export interface CommandPalettePageItem {
  path: string;
  label: string;
  icon: LucideIcon;
  iconClassName?: string;
  shortcut?: string;
  keywords?: readonly string[];
}

export type WorkstationActionId =
  | "toggle-theme"
  | "toggle-sidebar"
  | "toggle-inspector"
  | "keyboard-shortcuts";

export interface CommandPaletteWorkstationAction {
  id: WorkstationActionId;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  keywords?: readonly string[];
}

export const COMMAND_PALETTE_CREATE_ACTIONS: readonly CommandPaletteCreateAction[] = [
  { id: "mission", label: "Create new mission", icon: Rocket, iconClassName: "text-primary", keywords: ["new", "start"] },
  {
    id: "issue",
    label: "Create new work item",
    icon: SquarePen,
    iconClassName: "text-emerald-700 dark:text-emerald-300",
    shortcut: "C",
    keywords: ["new", "issue", "task"],
  },
  { id: "agent", label: "Create new agent", icon: Plus, iconClassName: "text-primary", keywords: ["hire", "bot"] },
  {
    id: "project",
    label: "Create new work context",
    icon: Plus,
    iconClassName: "text-primary",
    keywords: ["project", "workspace"],
  },
];

export const COMMAND_PALETTE_WORKSTATION_ACTIONS: readonly CommandPaletteWorkstationAction[] = [
  {
    id: "toggle-theme",
    label: "Toggle Theme",
    icon: SunMoon,
    keywords: ["dark", "light", "appearance", "mode", "color"],
  },
  {
    id: "toggle-sidebar",
    label: "Toggle Sidebar",
    icon: PanelLeft,
    shortcut: "[",
    keywords: ["nav", "navigation", "collapse", "expand"],
  },
  {
    id: "toggle-inspector",
    label: "Toggle Inspector",
    icon: PanelRight,
    shortcut: "]",
    keywords: ["panel", "properties", "drawer", "details"],
  },
  {
    id: "keyboard-shortcuts",
    label: "Keyboard Shortcuts",
    icon: Keyboard,
    shortcut: "?",
    keywords: ["hotkeys", "help", "cheatsheet", "keys"],
  },
];

export const COMMAND_PALETTE_PAGES: readonly CommandPalettePageItem[] = [
  { path: "/dashboard", label: "Dashboard", icon: LayoutDashboard, shortcut: "1" },
  { path: "/missions", label: "Missions", icon: Rocket, shortcut: "2" },
  { path: "/issues", label: "Work", icon: CircleDot, shortcut: "3", keywords: ["issues", "tasks"] },
  { path: "/inbox", label: "Inbox", icon: Inbox, shortcut: "4" },
  { path: "/human-operator", label: "Human Operator", icon: UserRoundCheck, shortcut: "5" },
  { path: "/channels", label: "Threads", icon: MessageSquare, keywords: ["channels", "chat", "messages", "스레드"] },
  { path: "/approvals", label: "Approvals", icon: ShieldCheck, keywords: ["pending", "reviews", "gates"] },
  { path: "/org", label: "Org", icon: Network, keywords: ["org chart", "organization", "hierarchy"] },
  { path: "/agent-wiki", label: "Wiki", icon: Brain, keywords: ["agent wiki", "knowledge", "docs"] },
  { path: "/agents", label: "Agents", icon: Cpu },
  { path: "/bots", label: "Bots", icon: Bot, keywords: ["공유 채널", "shared channels", "connectors", "terminals"] },
  {
    path: "/bots?tab=endpoints",
    label: "개인 단말 봇 (Personal Endpoints)",
    icon: Cpu,
    keywords: ["personal", "endpoints", "device", "local", "개인 봇", "단말"],
  },
  {
    path: "/bots?tab=external-channels",
    label: "외부 IM 채널 (Telegram 등)",
    icon: MessageSquare,
    keywords: ["telegram", "im", "external", "channel-config", "외부 채널", "텔레그램"],
  },
  { path: "/workflows", label: "Workflows", icon: Workflow },
  { path: "/scheduler", label: "Scheduler", icon: CalendarClock },
  { path: "/skills", label: "Skills", icon: Boxes },
  { path: "/quality", label: "Quality", icon: ListChecks },
  { path: "/projects", label: "Work Contexts", icon: Hexagon, keywords: ["projects"] },
  { path: "/instructions", label: "Instructions", icon: BookOpen },
  { path: "/costs", label: "Costs", icon: DollarSign, iconClassName: "text-amber-700 dark:text-amber-400" },
  { path: "/activity", label: "Activity", icon: History },
  { path: "/company/settings", label: "Settings", icon: Settings },
];
