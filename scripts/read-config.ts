#!/usr/bin/env node
// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { readFileSync } from "node:fs";

const [path, fallback] = process.argv.slice(2);
const config = JSON.parse(readFileSync("autoresearch.config.json", "utf8")) as Record<string, unknown>;
const value = path.split(".").reduce<unknown>((current, key) => (
  current && typeof current === "object" ? (current as Record<string, unknown>)[key] : undefined
), config);
console.log(value == null ? (fallback ?? "") : String(value));

