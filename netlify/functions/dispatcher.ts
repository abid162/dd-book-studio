/** Scheduled every minute: time out stuck jobs, send queued jobs to n8n, advance finished pages. */
import type { Config } from "@netlify/functions";
import { dispatch } from "../../src/server/dispatcher";

export default async () => {
  const report = await dispatch({ allowSleep: true, budgetMs: 25_000 });
  console.log("dispatch", JSON.stringify(report));
};

export const config: Config = { schedule: "* * * * *" };
