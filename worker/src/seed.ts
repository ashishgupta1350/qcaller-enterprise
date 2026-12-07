// Starting knowledge for a new company: the projects researched for One Group (knowledge/*.md, sourced and dated).
// Created once, when the owner first signs in. The owner can edit or delete them in Projects.
import clermont from "../../knowledge/the-clermont.md";
import oneCityRohtak from "../../knowledge/one-city-rohtak.md";
import type { Env } from "./env";
import { newId } from "./http";

const SEED = [
  { name: "The Clermont", city: "Mohali", title: "Research: The Clermont (Dec 2026)", body: clermont },
  { name: "One City Rohtak", city: "Rohtak", title: "Research: ONE City Rohtak, Sectors 37 and 27A (Dec 2026)", body: oneCityRohtak },
];

export function seedStatements(env: Env, companyId: string, ownerId: string, now: number): D1PreparedStatement[] {
  return SEED.flatMap((p) => {
    const projectId = newId("pr");
    return [
      env.DB.prepare("INSERT INTO projects (id, company_id, name, city, created_at) VALUES (?, ?, ?, ?, ?)").bind(projectId, companyId, p.name, p.city, now),
      env.DB.prepare("INSERT INTO project_sources (id, company_id, project_id, kind, title, body, created_by, created_at) VALUES (?, ?, ?, 'research', ?, ?, ?, ?)")
        .bind(newId("src"), companyId, projectId, p.title, p.body, ownerId, now),
    ];
  });
}
