import type { CSSProperties } from "react";

export const pageStyle: CSSProperties = {
  display: "grid",
  gap: "20px",
  padding: "5px",
  fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
  color: "var(--pw-token-text-primary)",
};

export const sectionStyle: CSSProperties = {
  display: "grid",
  gap: "12px",
  padding: "16px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "12px",
  background: "var(--pw-token-bg-surface)",
};

export const headerRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12px",
};

export const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: "28px",
  lineHeight: 1.2,
  fontWeight: 700,
};

export const sectionTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: "18px",
  lineHeight: 1.3,
  fontWeight: 600,
};

export const mutedTextStyle: CSSProperties = {
  margin: 0,
  color: "var(--pw-token-text-muted)",
  fontSize: "14px",
  lineHeight: 1.5,
};

export const noticeStyle = (tone: "info" | "error" | "success"): CSSProperties => ({
  ...mutedTextStyle,
  padding: "8px 10px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  color: tone === "error" ? "var(--pw-token-danger-text)" : tone === "success" ? "var(--pw-token-success-text)" : "var(--pw-token-text-muted)",
  background: tone === "error"
    ? "var(--pw-token-danger-soft)"
    : tone === "success"
      ? "var(--pw-token-success-soft)"
      : "var(--pw-token-bg-surface-raised)",
});

export const highlightedRunRowStyle: CSSProperties = {
  background: "var(--pw-token-success-soft)",
  boxShadow: "inset 3px 0 0 var(--pw-token-success)",
};

export const tableStyle: CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  fontSize: "14px",
};

export const thStyle: CSSProperties = {
  padding: "10px 12px",
  borderBottom: "1px solid var(--pw-token-border)",
  textAlign: "left",
  fontSize: "12px",
  fontWeight: 600,
  letterSpacing: "0.04em",
  textTransform: "uppercase",
  color: "var(--pw-token-text-muted)",
};

export const tdStyle: CSSProperties = {
  padding: "12px",
  borderBottom: "1px solid var(--pw-token-border)",
  verticalAlign: "top",
};

export const widgetStyle: CSSProperties = {
  display: "grid",
  gap: "10px",
  padding: "14px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "12px",
  background: "var(--pw-token-bg-surface)",
  fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif",
  color: "var(--pw-token-text-primary)",
};

export const widgetTitleStyle: CSSProperties = {
  margin: 0,
  fontSize: "14px",
  lineHeight: 1.2,
  fontWeight: 600,
};

export const widgetCountStyle: CSSProperties = {
  fontSize: "28px",
  lineHeight: 1,
  fontWeight: 700,
};

export const badgeRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "8px",
};

export const buttonStyle: CSSProperties = {
  padding: "8px 12px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  background: "var(--pw-token-bg-surface)",
  color: "var(--pw-token-text-primary)",
  cursor: "pointer",
  fontSize: "13px",
};

export const buttonDisabledStyle: CSSProperties = {
  opacity: 0.65,
  cursor: "not-allowed",
};

export const primaryButtonStyle: CSSProperties = {
  ...buttonStyle,
  background: "color-mix(in srgb, var(--pw-token-text-primary) 14%, var(--pw-token-bg-surface))",
};

export const dangerButtonStyle: CSSProperties = {
  ...buttonStyle,
  background: "color-mix(in srgb, var(--pw-token-danger) 18%, var(--pw-token-bg-surface))",
};

export const inputStyle: CSSProperties = {
  width: "100%",
  padding: "8px 10px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "8px",
  background: "var(--pw-token-surface-25d-bg)",
  color: "var(--pw-token-text-primary)",
  fontSize: "13px",
};

export const textareaStyle: CSSProperties = {
  ...inputStyle,
  minHeight: "150px",
  resize: "vertical",
};

export const helpIconStyle: CSSProperties = {
  appearance: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "16px",
  height: "16px",
  padding: 0,
  border: "1px solid var(--pw-token-border)",
  borderRadius: "50%",
  background: "transparent",
  color: "var(--pw-token-text-muted)",
  fontFamily: "inherit",
  fontSize: "11px",
  fontWeight: 700,
  lineHeight: 1,
  cursor: "pointer",
  flex: "0 0 auto",
  position: "relative",
  userSelect: "none",
};

export const helpTooltipStyle: CSSProperties = {
  position: "fixed",
  zIndex: 10000,
  width: "min(280px, calc(100vw - 16px))",
  padding: "8px 10px",
  border: "1px solid var(--pw-token-border-strong)",
  borderRadius: "8px",
  background: "var(--pw-token-bg-surface-raised)",
  color: "var(--pw-token-text-primary)",
  boxShadow: "0 12px 28px rgb(var(--pw-token-sheet-shadow-rgb) / 0.42)",
  fontSize: "12px",
  fontWeight: 500,
  lineHeight: 1.45,
  overflowWrap: "anywhere",
  pointerEvents: "auto",
};

export const paginationBarStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12px",
  marginTop: "12px",
};

export const paginationInfoStyle: CSSProperties = {
  ...mutedTextStyle,
  fontSize: "12px",
};

export const filterTabStyle = (isActive: boolean): CSSProperties => ({
  padding: "6px 14px",
  border: "1px solid var(--pw-token-border)",
  borderRadius: "6px",
  background: isActive
    ? "color-mix(in srgb, var(--pw-token-text-primary) 14%, var(--pw-token-bg-surface))"
    : "var(--pw-token-bg-surface)",
  color: "var(--pw-token-text-primary)",
  cursor: "pointer",
  fontSize: "12px",
  fontWeight: isActive ? 700 : 500,
  opacity: isActive ? 1 : 0.7,
});

export const selectStyle: CSSProperties = {
  ...inputStyle,
  appearance: "none",
  backgroundImage: "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' fill='rgb(138,128,116)' viewBox='0 0 16 16'%3E%3Cpath d='M8 11L3 6h10z'/%3E%3C/svg%3E\")",
  backgroundRepeat: "no-repeat",
  backgroundPosition: "right 10px center",
  paddingRight: "28px",
};

export const graphPolicyBadgeStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  maxWidth: "100%",
  padding: "2px 5px",
  border: "1px solid color-mix(in srgb, var(--pw-token-text-muted) 32%, transparent)",
  borderRadius: "999px",
  color: "var(--pw-token-text-muted)",
  fontSize: "10px",
  fontWeight: 700,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

export function statusBadgeStyle(status: string): CSSProperties {
  const normalized = status.trim().toLowerCase();
  const base: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    padding: "2px 8px",
    borderRadius: "999px",
    fontSize: "12px",
    fontWeight: 600,
    border: "1px solid var(--pw-token-border)",
    color: "var(--pw-token-text-primary)",
  };

  if (normalized === "running" || normalized === "active") {
    return {
      ...base,
      background: "color-mix(in srgb, var(--pw-token-accent) 16%, var(--pw-token-surface-25d-bg))",
    };
  }

  if (normalized === "completed") {
    return {
      ...base,
      background: "color-mix(in srgb, var(--pw-token-success) 18%, var(--pw-token-surface-25d-bg))",
    };
  }

  if (normalized === "succeeded" || normalized === "success" || normalized === "done") {
    return {
      ...base,
      background: "color-mix(in srgb, var(--pw-token-success) 22%, var(--pw-token-surface-25d-bg))",
    };
  }

  if (normalized === "failed" || normalized === "aborted") {
    return {
      ...base,
      background: "color-mix(in srgb, var(--pw-token-danger) 20%, var(--pw-token-surface-25d-bg))",
    };
  }

  if (normalized === "timed-out" || normalized === "paused") {
    return {
      ...base,
      background: "color-mix(in srgb, var(--pw-token-warning) 20%, var(--pw-token-surface-25d-bg))",
    };
  }

  if (normalized === "skipped") {
    return {
      ...base,
      background: "color-mix(in srgb, var(--pw-token-text-muted) 14%, var(--pw-token-surface-25d-bg))",
    };
  }

  return {
    ...base,
    background: "color-mix(in srgb, var(--pw-token-surface-25d-bg) 78%, var(--pw-token-bg-surface))",
  };
}
