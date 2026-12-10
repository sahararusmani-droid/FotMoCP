
import {
  expectedGoals,
  fotmobRequest,
  parseMatchId,
  recentFixtures,
  summarizeAvailability,
  summarizeDetails,
  summarizeGameStateRecords,
  summarizeGoalkeepers,
  summarizeMatch,
  summarizePlayerWorkload,
  summarizePredictionContext,
  summarizeSearch,
  summarizeTeamForm,
  summarizeTeamSeasonProfile,
} from "./fotmob.js";

import { createServer } from "node:http";

const integer = { type: "integer", minimum: 1 };
const matchReference = { oneOf: [integer, { type: "string", minLength: 1 }] };
const limit = { type: "integer", minimum: 5, maximum: 20, default: 10 };
const schema = (properties, required) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer`);
  return value;
}

function historyLimit(value) {
  if (value === undefined) return 10;
  if (!Number.isInteger(value) || value < 5 || value > 20)
    throw new Error("limit must be an integer from 5 to 20");
  return value;
}

const matchDetails = (id) =>
  fotmobRequest(`/matchDetails?matchId=${parseMatchId(id)}`);

const teamData = (id) =>
  fotmobRequest(`/teams?id=${positiveInteger(id, "teamId")}`);

const tools = [
  {
    name: "search_fotmob",
    description: "Search teams, players, leagues and matches.",
    inputSchema: schema({ query: { type: "string", minLength: 2 } }, ["query"]),
    async run({ query }) {
      return summarizeSearch(await fotmobRequest(
        `/search/suggest?term=${encodeURIComponent(query.trim())}&hits=10&lang=en`
      ));
    },
  },
  {
    name: "find_matches",
    description: "Find FotMob matches on a UTC date.",
    inputSchema: schema({ date: { type: "string" } }, ["date"]),
    async run({ date }) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
        throw new Error("date must use YYYY-MM-DD");
      const data = await fotmobRequest(`/matches?date=${date.replaceAll("-", "")}`);
      return (data.leagues ?? []).flatMap(league =>
        (league.matches ?? []).map(match =>
          summarizeMatch({ ...match, league: { name: league.name } })
        )
      );
    },
  },
  {
    name: "get_team_season_profile",
    description: "Get team table, xG, xGA and season profile.",
    inputSchema: schema({ teamId: integer }, ["teamId"]),
    async run({ teamId }) {
      return summarizeTeamSeasonProfile(await teamData(teamId), teamId);
    },
  },
  {
    name: "get_team_availability",
    description: "Get injured players and return dates.",
    inputSchema: schema({ teamId: integer }, ["teamId"]),
    async run({ teamId }) {
      return summarizeAvailability(await teamData(teamId));
    },
  },
  {
    name: "get_player_workload",
    description: "Get player recent minutes and injury status.",
    inputSchema: schema({ playerId: integer }, ["playerId"]),
    async run({ playerId }) {
      return summarizePlayerWorkload(await fotmobRequest(`/playerData?id=${positiveInteger(playerId, "playerId")}`));
    },
  },
  {
    name: "get_goalkeeper_match_stats",
    description: "Get goalkeeper match statistics.",
    inputSchema: schema({ matchId: matchReference }, ["matchId"]),
    async run({ matchId }) {
      return summarizeGoalkeepers(await matchDetails(matchId));
    },
  },
  {
    name: "get_team_game_state_record",
    description: "Get team results after leading or trailing.",
    inputSchema: schema({ teamId: integer, limit }, ["teamId"]),
    async run({ teamId, limit: n }) {
      const team = await teamData(teamId);
      const fixtures = recentFixtures(team, historyLimit(n));
      const details = await Promise.all(fixtures.map(async f => {
        try { return [f.id, await matchDetails(f.id)]; }
        catch { return [f.id, null]; }
      }));
      return summarizeGameStateRecords(teamId, fixtures, new Map(details));
    },
  },
  {
    name: "get_match_prediction_context",
    description: "Get match events, lineups, momentum, form and H2H.",
    inputSchema: schema({ matchId: matchReference }, ["matchId"]),
    async run({ matchId }) {
      return summarizePredictionContext(await matchDetails(matchId));
    },
  },
  {
    name: "get_team_form",
    description: "Get recent team form and home away splits.",
    inputSchema: schema({ teamId: integer, limit }, ["teamId"]),
    async run({ teamId, limit: n }) {
      const count = historyLimit(n);
      const team = await teamData(teamId);
      const fixtures = recentFixtures(team, count);
      const xg = await Promise.all(fixtures.map(async f => {
        try { return [f.id, expectedGoals(await matchDetails(f.id))]; }
        catch { return [f.id, {}]; }
      }));
      return summarizeTeamForm(team, teamId, count, new Map(xg));
    },
  },
  {
    name: "get_match_stats",
    description: "Get match score and team/player statistics.",
    inputSchema: schema({ matchId: matchReference }, ["matchId"]),
    async run({ matchId }) {
      return summarizeDetails(await matchDetails(matchId));
    },
  },
];

const publicTools = tools.map(({ run, ...tool }) => tool);

async function handle(message) {
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  const error = (code, text) => ({
    jsonrpc: "2.0",
    id: message.id ?? null,
    error: { code, message: text },
  });

  if (!message || message.jsonrpc !== "2.0" || !message.method)
    return error(-32600, "Invalid request");

  if (message.method === "notifications/initialized")
    return null;

  if (!("id" in message)) return null;

  if (message.method === "initialize") {
    return reply({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "fotmob", version: "0.1.0" },
    });
  }

  if (message.method === "ping") return reply({});
  if (message.method === "tools/list")
    return reply({ tools: publicTools });

  if (message.method !== "tools/call")
    return error(-32601, "Method not found");

  const tool = tools.find(t => t.name === message.params?.name);
  if (!tool)
    return error(-32602, "Unknown tool");

  try {
    const result = await tool.run(message.params?.arguments ?? {});
    return reply({
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    });
  } catch (e) {
    return reply({
      content: [{ type: "text", text: `Error: ${e.message}` }],
      isError: true,
    });
  }
}

const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, MCP-Protocol-Version");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }

  if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("FotMob MCP server is running");
    return;
  }

  if (req.url !== "/mcp" || req.method !== "POST") {
    res.writeHead(404).end("Not found");
    return;
  }

  let body = "";
  for await (const chunk of req) body += chunk;

  try {
    const message = JSON.parse(body);
    const result = await handle(message);

    if (result === null) {
      res.writeHead(202).end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    }));
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`FotMob MCP listening on port ${PORT}`);
});
