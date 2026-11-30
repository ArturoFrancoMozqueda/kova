export type SignupRequest = {
  email: string;
  password: string;
  tenant_name: string;
  accepted_terms: boolean;
  billing_offer_revision?: string;
};

export type SignupReason = "signup_received";

export type SignupResponse = {
  message: string;
  reason: SignupReason;
  user_id: string | null;
  tenant_id: string | null;
  dev_verification_token: string | null;
};

export type LoginRequest = {
  email: string;
  password: string;
};

export type MessageResponse = {
  message: string;
  dev_reset_token?: string | null;
};

export type MeResponse = {
  user: {
    id: string;
    email: string;
    tenant_id: string;
    role: string;
    /** Unverified accounts can sign in and operate, but cannot subscribe.
     * Optional so an older cached session shape degrades to "verified" rather
     * than nagging someone who already confirmed. */
    email_verified?: boolean;
  };
  tenant_id: string;
  tenant_name: string;
  feature_flags: Record<string, boolean>;
};

export type CommercialAccess = {
  allowed: boolean;
  reason: string;
  valid_until: string | null;
  plan_code?: import("@/billing/entitlements").PlanCode | "unknown";
  plan_name?: string;
  features?: string[];
  limits?: { product_image_bytes: number | null; branches?: number | null };
};

export type SessionProbeResponse =
  | {
      authenticated: false;
      commercial_access?: null;
      user?: null;
      tenant_id?: null;
      tenant_name?: null;
      feature_flags?: null;
    }
  | {
      authenticated: true;
      commercial_access?: CommercialAccess;
      user: MeResponse["user"];
      tenant_id: string;
      tenant_name: string;
      feature_flags: Record<string, boolean>;
      /** "pin": opened with a quick cashier PIN, without administration. Absent on older backends. */
      auth_method?: "password" | "pin";
      /** This browser is a counter device enabled for the quick cashier switch. */
      quick_switch_device?: { id: string; name: string } | null;
    };
