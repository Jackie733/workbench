import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../api.ts";
import { queryClient, queryKeys } from "./cache.ts";
import { refreshQueries } from "./updates.ts";

export function useNodeDiagnosticsQuery(nodeId: string, connection: number | null | undefined, enabled = true) {
  return useQuery({
    // Responses belong to their issuing connection, including manual refreshes and polls.
    queryKey: [...queryKeys.nodeDiagnostics(nodeId), connection],
    queryFn: ({ signal }) => api.getNodeDiagnostics(nodeId, signal),
    enabled,
    staleTime: 0,
    refetchOnMount: "always",
    refetchInterval: enabled ? 5_000 : false,
    retry: false,
  });
}

export function useManagementOperationsQuery(nodeId?: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.managementOperations(nodeId),
    queryFn: ({ signal }) => api.listManagementOperations(nodeId, signal),
    enabled,
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
}

export function useRequirementArchivePreviewQuery(projectId: string, id: string, connection: string, enabled: boolean) {
  return useQuery({
    // A late response from an earlier connection must never authorize archival.
    queryKey: [...queryKeys.requirementArchivePreview(projectId, id), connection],
    queryFn: ({ signal }) => api.getRequirementArchivePreview(projectId, id, signal),
    enabled,
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
}

export function useSetNodeAdmissionMutation() {
  return useMutation({
    mutationFn: ({ nodeId, input }: { nodeId: string; input: Parameters<typeof api.setNodeAdmission>[1] }) => api.setNodeAdmission(nodeId, input),
    retry: false,
    onSettled: (_, __, { nodeId }) => {
      refreshQueries({ nodeId, areas: ["hub", "nodeDiagnostics", "managementOperations"] });
    },
  });
}

export function useSetRequirementArchiveMutation() {
  return useMutation({
    mutationFn: ({ projectId, id, input }: { projectId: string; id: string; input: Parameters<typeof api.setRequirementArchive>[2] }) => api.setRequirementArchive(projectId, id, input),
    retry: false,
    onSettled: () => {
      refreshQueries({ areas: ["managementOperations"] });
    },
  });
}

export function useReconcileManagementOperationMutation() {
  return useMutation({
    mutationFn: api.reconcileManagementOperation,
    retry: false,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["hub", "managementOperations"] }),
  });
}

export function useRetireManagementOperationMutation() {
  return useMutation({
    mutationFn: api.retireManagementOperation,
    retry: false,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["hub", "managementOperations"] }),
  });
}
