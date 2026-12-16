import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldCheck } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

interface ConsentReview {
  id: string;
  campaign_id: string;
  campaign_name: string;
  user_id: string;
  attested_by_email: string | null;
  consent_source: string;
  consent_notes: string | null;
  contact_count: number;
  attested_at: string;
  review_status: "pending" | "approved" | "rejected" | "superseded";
  reviewed_at: string | null;
  review_notes: string | null;
  requested_status: string | null;
  scheduled_start: string | null;
}

async function invoke<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("review-campaign-consent", { body });
  if (error) throw error;
  return data as T;
}

export function CampaignConsentReview() {
  const [notes, setNotes] = useState<Record<string, string>>({});
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: reviews, isLoading, error } = useQuery({
    queryKey: ["admin-campaign-consent-reviews"],
    queryFn: async () => (await invoke<{ reviews: ConsentReview[] }>({ action: "list" })).reviews,
  });

  const review = useMutation({
    mutationFn: async ({ id, decision }: { id: string; decision: "approved" | "rejected" }) =>
      invoke({
        action: "review",
        attestation_id: id,
        decision,
        review_notes: notes[id] ?? "",
      }),
    onSuccess: (_, variables) => {
      toast({ title: variables.decision === "approved" ? "Consent approved" : "Consent rejected" });
      queryClient.invalidateQueries({ queryKey: ["admin-campaign-consent-reviews"] });
    },
    onError: () => {
      toast({
        title: "Review not saved",
        description: "Check your review notes. You cannot review your own campaign.",
        variant: "destructive",
      });
    },
  });

  return (
    <section className="space-y-4" aria-labelledby="campaign-consent-heading">
      <div>
        <h2 id="campaign-consent-heading" className="text-lg font-semibold flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-primary" /> Campaign consent
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          Review the consent evidence before a campaign can call its contacts. A different administrator must review your own campaigns.
        </p>
      </div>

      {isLoading && <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading consent reviews" />}
      {error && <p className="text-sm text-destructive">Consent reviews could not be loaded.</p>}
      {!isLoading && !error && reviews?.length === 0 && (
        <p className="text-sm text-muted-foreground">No campaign consent requests have been submitted.</p>
      )}

      {reviews?.map((item) => {
        const canReview = item.review_status !== "superseded";
        const itemNotes = notes[item.id] ?? "";
        return (
          <Card key={item.id}>
            <CardHeader className="pb-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <CardTitle className="text-base">{item.campaign_name}</CardTitle>
                  <p className="text-xs text-muted-foreground mt-1">
                    {item.attested_by_email ?? "Account owner"} · {item.contact_count} contacts · {new Date(item.attested_at).toLocaleString()}
                  </p>
                </div>
                <Badge variant={item.review_status === "approved" ? "default" : item.review_status === "rejected" ? "destructive" : "secondary"}>
                  {item.review_status}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <p><span className="font-medium">Consent source:</span> {item.consent_source.replace(/_/g, " ")}</p>
              <p><span className="font-medium">Submitted evidence:</span> {item.consent_notes || "No evidence notes supplied."}</p>
              {item.review_notes && <p><span className="font-medium">Last review:</span> {item.review_notes}</p>}
              {canReview && (
                <div className="space-y-2">
                  <Textarea
                    aria-label={`Review notes for ${item.campaign_name}`}
                    placeholder="Describe the consent evidence checked and the reason for your decision"
                    value={itemNotes}
                    onChange={(event) => setNotes(current => ({ ...current, [item.id]: event.target.value }))}
                    maxLength={2000}
                  />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      disabled={itemNotes.trim().length < 10 || review.isPending}
                      onClick={() => review.mutate({ id: item.id, decision: "approved" })}
                    >
                      Approve and allow calls
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={itemNotes.trim().length < 10 || review.isPending}
                      onClick={() => review.mutate({ id: item.id, decision: "rejected" })}
                    >
                      Reject
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        );
      })}
    </section>
  );
}
