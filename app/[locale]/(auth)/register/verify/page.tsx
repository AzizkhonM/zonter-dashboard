"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import OtpVerify from "@/components/auth/OtpVerify";

export default function VerifyPage() {
  const router = useRouter();
  const [pending, setPending] = useState<{
    id: string | null;
    email: string;
  } | null>(null);

  useEffect(() => {
    function followRegistration() {
      const email = localStorage.getItem("pendingEmail");

      if (!email) {
        setPending(null);
        router.replace(".");
      } else {
        setPending({ id: localStorage.getItem("pendingId"), email });
      }
    }

    followRegistration();

    // Another tab may start a new registration or finish this one.
    window.addEventListener("storage", followRegistration);
    return () => window.removeEventListener("storage", followRegistration);
  }, [router]);

  if (!pending) {
    return null;
  }

  // The key starts over for a new registration, even with the same email.
  return (
    <OtpVerify
      key={`${pending.id}:${pending.email}`}
      email={pending.email}
      type="register"
    />
  );
}