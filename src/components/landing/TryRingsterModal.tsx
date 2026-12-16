import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Phone, Loader2, MessageSquareText } from "lucide-react";
import { useToast } from "@/components/ui/use-toast";
import { supabase } from "@/integrations/supabase/client";

const countryCodes = [
  { code: "+1", country: "US", flag: "🇺🇸" },
  { code: "+1", country: "CA", flag: "🇨🇦" },
  { code: "+44", country: "UK", flag: "🇬🇧" },
  { code: "+61", country: "AU", flag: "🇦🇺" },
  { code: "+49", country: "DE", flag: "🇩🇪" },
  { code: "+33", country: "FR", flag: "🇫🇷" },
  { code: "+34", country: "ES", flag: "🇪🇸" },
  { code: "+39", country: "IT", flag: "🇮🇹" },
  { code: "+81", country: "JP", flag: "🇯🇵" },
  { code: "+86", country: "CN", flag: "🇨🇳" },
  { code: "+91", country: "IN", flag: "🇮🇳" },
  { code: "+55", country: "BR", flag: "🇧🇷" },
  { code: "+52", country: "MX", flag: "🇲🇽" },
  { code: "+31", country: "NL", flag: "🇳🇱" },
  { code: "+46", country: "SE", flag: "🇸🇪" },
];

interface TryRingsterModalProps {
  trigger?: React.ReactNode;
}

export const TryRingsterModal = ({ trigger }: TryRingsterModalProps) => {
  const [open, setOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [step, setStep] = useState<"details" | "code">("details");
  const [requestId, setRequestId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const { toast } = useToast();

  const [formData, setFormData] = useState({
    name: "",
    countryCode: "+1",
    phoneNumber: "",
    company: "",
    website: "",
    consent: false,
  });

  const fullPhoneNumber = `${formData.countryCode}${formData.phoneNumber.replace(/\D/g, "")}`;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formData.name.trim()) {
      toast({ title: "Name required", description: "Please enter your name", variant: "destructive" });
      return;
    }
    if (!formData.phoneNumber.trim()) {
      toast({ title: "Phone number required", description: "Please enter your phone number", variant: "destructive" });
      return;
    }
    if (!formData.consent) {
      toast({ title: "Consent required", description: "Please agree to receive the text and call", variant: "destructive" });
      return;
    }

    setIsSubmitting(true);
    try {
      const { data, error } = await supabase.functions.invoke("try-ringster-call", {
        body: {
          action: "start",
          name: formData.name,
          phone_number: fullPhoneNumber,
          company: formData.company || undefined,
          website: formData.website || undefined,
        },
      });
      if (error || !data?.request_id) throw new Error("Could not send the verification code");
      setRequestId(data.request_id);
      setStep("code");
      toast({ title: "Code sent", description: "Enter the 6-digit code we texted to confirm this number is yours." });
    } catch {
      toast({ title: "Code not sent", description: "We could not send a verification code. Please try again.", variant: "destructive" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!requestId || !/^\d{6}$/.test(code)) {
      toast({ title: "Enter the 6-digit code", variant: "destructive" });
      return;
    }

    setIsSubmitting(true);
    try {
      const { error } = await supabase.functions.invoke("try-ringster-call", {
        body: { action: "verify", request_id: requestId, verification_code: code },
      });
      if (error) throw error;
      setSuccess(true);
      if (typeof window !== "undefined" && (window as any).fbq) {
        (window as any).fbq("track", "Lead", {
          content_name: "Try Ringster Demo Call",
          content_category: "Demo Call Request",
        });
      }
    } catch {
      toast({ title: "Code not accepted", description: "Check the code or request a fresh one.", variant: "destructive" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenChange = (newOpen: boolean) => {
    setOpen(newOpen);
    if (!newOpen) {
      setSuccess(false);
      setStep("details");
      setRequestId(null);
      setCode("");
      setFormData({ name: "", countryCode: "+1", phoneNumber: "", company: "", website: "", consent: false });
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger || (
          <Button size="lg" className="group bg-[#9b87f5] hover:bg-[#9b87f5]/90 text-white shadow-lg">
            <Phone className="mr-2 h-5 w-5" /> Try Ringster Now
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Phone className="h-5 w-5 text-[#9b87f5]" /> Get a Call from Ringster
          </DialogTitle>
          <DialogDescription>
            Get a quick call from our AI sales agent to learn how Ringster works, ask questions, or book a live demo. Standard carrier rates apply.
          </DialogDescription>
        </DialogHeader>

        {success ? (
          <div className="py-8 text-center">
            <div className="mx-auto w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mb-4">
              <Phone className="h-8 w-8 text-green-600" />
            </div>
            <h3 className="text-lg font-semibold text-foreground mb-2">You'll get a call in the next few seconds!</h3>
            <p className="text-muted-foreground text-sm">Our AI agent will call you shortly. Make sure your phone is nearby.</p>
          </div>
        ) : step === "code" ? (
          <form onSubmit={handleVerify} className="space-y-4">
            <div className="rounded-lg border p-4 text-sm text-muted-foreground">
              We texted a 6-digit code to <span className="font-medium text-foreground">{fullPhoneNumber}</span>. This confirms the person requesting the call can receive texts at this number.
            </div>
            <div className="space-y-2">
              <Label htmlFor="verification-code">Verification code *</Label>
              <Input
                id="verification-code"
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                maxLength={6}
                disabled={isSubmitting}
                autoFocus
              />
            </div>
            <Button type="submit" className="w-full bg-[#9b87f5] hover:bg-[#9b87f5]/90" disabled={isSubmitting || code.length !== 6}>
              {isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Phone className="mr-2 h-4 w-4" />}
              {isSubmitting ? "Verifying and setting up your call…" : "Verify & Call Me"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              disabled={isSubmitting}
              onClick={() => { setStep("details"); setRequestId(null); setCode(""); }}
            >
              Use a different number or request a new code
            </Button>
          </form>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="name">Name *</Label>
              <Input
                id="name"
                placeholder="Your name"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="phone">Phone Number *</Label>
              <div className="flex gap-2">
                <Select
                  value={formData.countryCode}
                  onValueChange={(value) => setFormData({ ...formData, countryCode: value })}
                  disabled={isSubmitting}
                >
                  <SelectTrigger className="w-[100px]"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {countryCodes.map((country) => (
                      <SelectItem key={`${country.country}-${country.code}`} value={country.code}>
                        {country.flag} {country.code}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Input
                  id="phone"
                  type="tel"
                  placeholder="(555) 123-4567"
                  value={formData.phoneNumber}
                  onChange={(e) => setFormData({ ...formData, phoneNumber: e.target.value })}
                  className="flex-1"
                  disabled={isSubmitting}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="company">Company (optional)</Label>
              <Input
                id="company"
                placeholder="Your company name"
                value={formData.company}
                onChange={(e) => setFormData({ ...formData, company: e.target.value })}
                disabled={isSubmitting}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="website">Website (optional)</Label>
              <Input
                id="website"
                type="url"
                placeholder="https://yourwebsite.com"
                value={formData.website}
                onChange={(e) => setFormData({ ...formData, website: e.target.value })}
                disabled={isSubmitting}
              />
            </div>
            <div className="flex items-start space-x-2">
              <Checkbox
                id="consent"
                checked={formData.consent}
                onCheckedChange={(checked) => setFormData({ ...formData, consent: checked as boolean })}
                disabled={isSubmitting}
              />
              <Label htmlFor="consent" className="text-xs text-muted-foreground leading-tight cursor-pointer">
                By clicking "Text My Code," I consent to receive a verification text and an automated call from Ringster at the phone number provided using an automated telephone dialing system. This call may be recorded for quality assurance. This consent is not required to make a purchase. Standard message and data rates may apply.
              </Label>
            </div>
            <Button type="submit" className="w-full bg-[#9b87f5] hover:bg-[#9b87f5]/90" disabled={isSubmitting}>
              {isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <MessageSquareText className="mr-2 h-4 w-4" />}
              {isSubmitting ? "Sending your verification code…" : "Text My Code"}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
};
