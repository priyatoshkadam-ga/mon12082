import "./globals.css";
import Link from "next/link";

export const metadata = {
  title: "GA4FIX — real-time tag & consent monitoring",
  description: "Real-user GA4, GTM, and consent monitoring with sub-2-second alerts."
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="shell">
          <nav className="nav">
            <Link href="/" className="nav-brand">
              <span className="dot">●</span> ga4fix
            </Link>
            <Link href="/" className="nav-link">Dashboard</Link>
            <Link href="/alerts" className="nav-link">Alerts</Link>
          </nav>
          <main className="main">{children}</main>
        </div>
      </body>
    </html>
  );
}
