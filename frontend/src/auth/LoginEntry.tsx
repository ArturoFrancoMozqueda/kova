import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { Skeleton } from "@/components/ui/skeleton";
import AuthView from "./AuthView";
import { QuickSwitchView } from "./QuickSwitchView";
import { getSwitchPeople, type SwitchPeople } from "./quickSwitch";

/** On a counter device enabled for the quick switch, signing in starts with "¿Quién vende?". */
export default function LoginEntry() {
  const [searchParams] = useSearchParams();
  const wantsPassword = searchParams.has("correo");
  const [device, setDevice] = useState<SwitchPeople | null | undefined>(wantsPassword ? null : undefined);

  useEffect(() => {
    if (wantsPassword) return;
    let cancelled = false;
    // 401 simply means this browser is not an enabled device: show the usual sign-in.
    void getSwitchPeople().then((people) => { if (!cancelled) setDevice(people); }).catch(() => { if (!cancelled) setDevice(null); });
    return () => { cancelled = true; };
  }, [wantsPassword]);

  if (device === undefined) return <div className="mx-auto mt-24 max-w-sm px-4" aria-busy="true"><Skeleton className="h-64 w-full rounded-kova-lg" /></div>;
  if (device) return <QuickSwitchView device={device} />;
  return <AuthView mode="login" />;
}
