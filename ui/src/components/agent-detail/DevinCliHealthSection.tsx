import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { agentsApi } from "../../api/agents";
import { queryKeys } from "../../lib/queryKeys";
import { Button } from "@/components/ui/button";
import { DevinCliHealthCard } from "../DevinCliHealthCard";

type DevinCliHealthSectionProps = {
  companyId: string;
  adapterType: string;
  command?: string;
};

function DevinCliHealthQuery({ companyId, command }: Omit<DevinCliHealthSectionProps, "adapterType">) {
  const query = useQuery({
    queryKey: queryKeys.agents.devinCliHealth(companyId, command),
    queryFn: () => agentsApi.devinCliHealth(companyId, command),
    staleTime: 30_000,
    retry: false,
  });

  let content: ReactNode;
  if (query.isPending) {
    content = (
      <div role="status" className="rounded-lg border border-border bg-card px-3 py-2 text-sm text-muted-foreground">
        Checking Devin CLI health...
      </div>
    );
  } else if (query.isError) {
    content = (
      <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">
        <span className="font-medium">Unable to check Devin CLI health.</span>
        <span className="ml-2 text-muted-foreground">
          {query.error instanceof Error ? query.error.message : "Unknown error"}
        </span>
      </div>
    );
  } else {
    content = <DevinCliHealthCard health={query.data} />;
  }

  return (
    <div className="space-y-2" data-testid="devin-cli-health-section">
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
        >
          {query.isFetching ? "Checking..." : "Refresh"}
        </Button>
      </div>
      {content}
    </div>
  );
}

export function DevinCliHealthSection({ companyId, adapterType, command }: DevinCliHealthSectionProps) {
  if (adapterType !== "devin_local") return null;
  return <DevinCliHealthQuery companyId={companyId} command={command} />;
}
