// B1 of the review of PR #89: ordinary React, Next.js and NestJS files that the check must READ (no unchecked reason) and
// whose import edges it must report exactly. A check that refuses these is not usable (L66). Written by hand, not generated.
export type Fixture = { name: string; text: string; edges: string[] };

export const FIXTURES: Fixture[] = [
  { name: "Conditional.tsx", edges: ["react"], text: `import React from "react";
export function Banner({ ok }: { ok: boolean }) {
  return <div>{ok && <b>yes</b>} {!ok && <i>don't</i>}</div>;
}
` },
  { name: "List.tsx", edges: ["react"], text: `import { useMemo } from "react";
export function List({ items }: { items: string[] }) {
  const sorted = useMemo(() => [...items].sort(), [items]);
  return <ul>{sorted.map((i) => <li key={i}>{i}</li>)}</ul>;
}
` },
  { name: "Mixed.tsx", edges: [], text: `export const Mixed = ({ y }: { y: string }) => <p><b>x</b> and {"y"} or {y}</p>;
` },
  { name: "Apostrophes.jsx", edges: ["./Button.jsx"], text: `import Button from "./Button.jsx";
export default function Help() {
  return (
    <section>
      <h2>Can't log in?</h2>
      <p>We'll send a link. Don't share it. It's valid for an hour.</p>
      <Button label="Send" />
    </section>
  );
}
` },
  { name: "Links.tsx", edges: ["next/link"], text: `import Link from "next/link";
export default function Footer() {
  return (
    <footer>
      <a href="https://example.com/a//b">example.com</a> // not a comment
      <Link href="/about">About us</Link> / <Link href="/terms">Terms</Link>
    </footer>
  );
}
` },
  { name: "page.tsx", edges: ["next", "../lib/db"], text: `import type { Metadata } from "next";
import { getPosts } from "../lib/db";
export const metadata: Metadata = { title: "Blog" };
export default async function Page() {
  const posts = await getPosts();
  return <main>{posts.length === 0 ? <p>Nothing here yet.</p> : posts.map((p) => <article key={p.id}><h2>{p.title}</h2></article>)}</main>;
}
` },
  { name: "route.ts", edges: ["next/server", "@/lib/auth"], text: `import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
const SLUG = /^\\/api\\/(\\w+)\\/?$/;
export async function GET(req: Request) {
  const session = await auth();
  const m = SLUG.exec(new URL(req.url).pathname);
  return NextResponse.json({ ok: session !== null, slug: m?.[1] ?? null });
}
` },
  { name: "layout.tsx", edges: ["./globals.css", "next/font/google"], text: `import "./globals.css";
import { Inter } from "next/font/google";
const inter = Inter({ subsets: ["latin"] });
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en"><body className={inter.className}>{children}</body></html>;
}
` },
  { name: "Form.tsx", edges: ["react"], text: `import { useState } from "react";
export function Form({ onSave }: { onSave: (v: string) => void }) {
  const [v, setV] = useState("");
  const valid = /^[a-z]+$/.test(v);
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (valid) onSave(v); }}>
      <input value={v} onChange={(e) => setV(e.target.value)} />
      {!valid && <span>letters only, e.g. "abc" / 'xyz'</span>}
    </form>
  );
}
` },
  { name: "Counter.jsx", edges: ["react"], text: `import { useEffect, useState } from "react";
export default function Counter() {
  const [n, setN] = useState(0);
  useEffect(() => { document.title = \`Clicked \${n} times\`; }, [n]);
  return <button onClick={() => setN(n + 1)}>{n} clicks / {n * 2} points</button>;
}
` },
  { name: "Table.tsx", edges: ["react"], text: `import React from "react";
type Row = { id: number; name: string; ratio: number };
export const Table = ({ rows }: { rows: Row[] }) => (
  <table>
    <tbody>
      {rows.map((r) => (
        <tr key={r.id}><td>{r.name}</td><td>{(r.ratio / 100).toFixed(1)}%</td></tr>
      ))}
    </tbody>
  </table>
);
` },
  { name: "comments.jsx", edges: [], text: `// This module will require a restart when the config changes; the constructor is not used.
/* The export order matters: see docs. We don't import anything here. */
export const x = 1; // it's fine
` },
  { name: "app.controller.ts", edges: ["@nestjs/common", "./app.service"], text: `import { Controller, Get } from "@nestjs/common";
import { AppService } from "./app.service";
@Controller("cats")
export class AppController {
  constructor(private readonly service: AppService) {}
  @Get(":id")
  find(): string { return this.service.hello(); }
}
` },
  { name: "app.service.ts", edges: ["@nestjs/common"], text: `import { Injectable } from "@nestjs/common";
@Injectable()
export class AppService {
  hello(): string { return \`Hello \${new Date().getFullYear()} / world\`; }
}
` },
  { name: "app.module.ts", edges: ["@nestjs/common", "./app.controller", "./app.service"], text: `import { Module } from "@nestjs/common";
import { AppController } from "./app.controller";
import { AppService } from "./app.service";
@Module({ controllers: [AppController], providers: [AppService] })
export class AppModule {}
` },
  { name: "main.ts", edges: ["@nestjs/core", "./app.module"], text: `import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
` },
  { name: "dto.ts", edges: ["class-validator"], text: `import { IsEmail, Length } from "class-validator";
export class CreateUserDto {
  @IsEmail() email!: string;
  @Length(8, 64) password!: string;
}
` },
  { name: "Modal.tsx", edges: ["react", "react-dom"], text: `import { createPortal } from "react-dom";
import { useRef } from "react";
export function Modal({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  return createPortal(<div ref={ref} role="dialog">{children} <small>Press Esc to close</small></div>, document.body);
}
` },
  { name: "hooks.ts", edges: ["react"], text: `import { useEffect, useState } from "react";
export function useFetch<T>(url: string) {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let live = true;
    fetch(url).then((r) => r.json()).then((d) => live && setData(d));
    return () => { live = false; };
  }, [url]);
  return data;
}
` },
  { name: "lazy.tsx", edges: ["react", "./Heavy"], text: `import { Suspense, lazy } from "react";
const Heavy = lazy(() => import("./Heavy"));
export const Page = () => <Suspense fallback={<p>Loading...</p>}><Heavy /></Suspense>;
` },
];
