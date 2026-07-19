import type { Metadata } from "next";

import "./styles.css";

export const metadata: Metadata = {
  title: "Deep-Space-Alexandria | On-chain Archive",
  description: "A locally indexed, verifiable archive on Terra Classic.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
