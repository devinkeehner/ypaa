import type { GlobalConfig } from "payload";
import { canAccessArea } from "@/lib/crm-access";

export const MobileProgram: GlobalConfig = {
  slug: "mobile-program",
  label: "Mobile Program",
  admin: { group: "Program" },
  access: {
    read: ({ req }) => canAccessArea(req.user, "program"),
    update: ({ req }) => canAccessArea(req.user, "program", true),
  },
  fields: [
    {
      name: "released",
      type: "checkbox",
      defaultValue: false,
      label: "Show the program",
      admin: { description: "Leave unchecked to show Coming soon in the app. Only published sessions are visible after release." },
    },
    {
      name: "releaseAlert",
      type: "ui",
      admin: { components: { Field: "@/components/admin/ReleaseMobileProgram#ReleaseMobileProgram" } },
    },
  ],
};
