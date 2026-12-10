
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
import { timingSafeEqual } from "node:crypto";

const PORT = process.env.PORT || 3000;
const MCP_TOKEN = process.env.MCP_TOKEN;

const integer = { type: "integer", minimum: 1 };
const matchReference = {
  oneOf: [integer, { type: "string", minLength: 1 }],
};
const limit = {
  type: "integer",
  minimum: 5,
  maximum: 20,
  default: 10,
};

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
    description: "Search names and get FotMob IDs for teams, players, leagues, and matches.",
    inputSchema: schema(
      { query: { type: "string", minLength: 2 } },
      ["query"]
    ),
    async run({ query }) {
      if (typeof query !== "string" || query.trim().length < 2)
        throw new Error("query must contain at least 2 characters");

      return summarizeSearch(
        await fotmobRequest(
          `/search/suggest?term=${encodeURIComponent(query.trim())}&hits=10&lang=en`
        )
      );
    },
  },
  {
    name: "find_matches",
    description: "List FotMob matches on a UTC date.",
    inputSchema: schema(
      { date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } },
      ["date"]
    ),
    async run({ date }) {
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
        throw new Error("date must use YYYY-MM-DD");

      const data = await fotmobRequest(
        `/matches?date=${date.replaceAll("-", "")}`
      );

      return (data.leagues ?? []).flatMap((league) =>
        (league.matches ?? []).map((match) =>
          summarizeMatch({
            ...match,
            league: { name: league.name },
          })
        )
      );
    },
  },
  {
    name: "get_team_season_profile",
    description: "Get a team's table record, xG, xGA, xPoints, and FIFA ranking when present.",
    inputSchema: schema({ teamId: integer }, ["teamId"]),
    async run({ teamId }) {
      return summarizeTeamSeasonProfile(await teamData(teamId), teamId);
    },
  },
  {
    name: "get_team_availability",
    description: "List injured players and their reported return dates.",
    inputSchema: schema({ teamId: integer }, ["teamId"]),
    async run({ teamId }) {
      return summarizeAvailability(await teamData(teamId));
    },
  },
  {
    name: "get_player_workload",
    description: "Get a player's recent minutes, last appearance, and injury status.",
    inputSchema: schema({ playerId: integer }, ["playerId"]),
    async run({ playerId }) {
      return summarizePlayerWorkload(
        await fotmobRequest(
          `/playerData?id=${positiveInteger(playerId, "playerId")}`
        )
      );
    },
  },
  {
    name: "get_goalkeeper_match_stats",
    description: "Get saves, shots on target faced, save percentage, xGOT faced, and goals prevented.",
    inputSchema: schema({ matchId: matchReference }, ["matchId"]),
    async run({ matchId }) {
      return summarizeGoalkeepers(await matchDetails(matchId));
    },
  },
  {
    name: "get_team_game_state_record",
    description: "Count recent wins, draws, and losses after a team led or trailed.",
    inputSchema: schema(
      { teamId: integer, limit },
      ["teamId"]
    ),
    async run({ teamId, limit: requestedLimit }) {
      const count = historyLimit(requestedLimit);
      const team = await teamData(teamId);
      const fixtures = recentFixtures(team, count);

      const details = await Promise.all(
        fixtures.map(async (fixture) => {
          try {
            return [fixture.id, await matchDetails(fixture.id)];
          } catch {
            return [fixture.id, null];
          }
        })
      );

      return summarizeGameStateRecords(
        teamId,
        fixtures,
        new Map(details)
      );
    },
  },
  {
    name: "get_match_prediction_context",
    description: "Get the clock, events, lineups, momentum, form, head-to-head, weather, venue, and competition.",
    inputSchema: schema({ matchId: matchReference }, ["matchId"]),
    async run({ matchId }) {
      return summarizePredictionContext(await matchDetails(matchId));
    },
  },
  {
    name: "get_team_form",
    description: "Get recent results and home/away splits, with ranking and per-match xG when present.",
    inputSchema: schema(
      { teamId: integer, limit },
      ["teamId"]
    ),
    async run({ teamId, limit: requestedLimit }) {
      const count = historyLimit(requestedLimit);
      const team = await teamData(teamId);
      const fixtures = recentFixtures(team, count);

      const xg = await Promise.all(
        fixtures.map(async (fixture) => {
          try {
            return [
              fixture.id,
              expectedGoals(await matchDetails(fixture.id)),
            ];
          } catch {
            return [fixture.id, {}];
          }
        })
      );

      return summarizeTeamForm(
        team,
        teamId,
        count,
        new Map(xg)
      );
    },
  },
  {
    name: "get_match_stats",
    description: "Get the score plus deduplicated team and player stats.",
    inputSchema: schema({ matchId: matchReference }, ["matchId"]),
    async run({ matchId }) {
      return summarizeDetails(await matchDetails(matchId));
    },
  },
];

const publicTools = tools.map(({ run, ...tool }) => tool);

function authorized(req) {
  if (!MCP_TOKEN) return false;

  const header = req.headers.authorization || "";
  const expected = `Bearer ${MCP_TOKEN}`;

  const actualBuffer = Buffer.from(header);
  const expectedBuffer = Buffer.from(expected);

  if (actualBuffer.length !== expectedBuffer.length)
    return false;

  return timingSafeEqual(actualBuffer, expectedBuffer);
}

async function handle(message) {
  const reply = (result) => ({
    jsonrpc: "2.0",
    id: message.id,
    result,
  });

  const error = (code, text) => ({
    jsonrpc: "2.0",
    id: message.id ?? null,
    error: { code, message: text },
  });

  if (!message || message.jsonrpc !== "2.0" || !message.method)
    return error(-32600, "Invalid request");

  if (message.method === "notifications/initialized")
    return null;

  if (!("id" in message))
    return null;

  if (message.method === "initialize") {
    return reply({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: {
        name: "fotmob",
        version: "0.1.0",
      },
    });
  }

  if (message.method === "ping")
    return reply({});

  if (message.method === "tools/list")
    return reply({ tools: publicTools });

  if (message.method !== "tools/call")
    return error(-32601, "Method not found");

  const tool = tools.find(
    (candidate) => candidate.name === message.params?.name
  );

  if (!tool)
    return error(-32602, "Unknown tool");

  try {
    const result = await tool.run(
      message.params?.arguments ?? {}
    );

    return reply({
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    });
  } catch (cause) {
    const errorText =
      cause instanceof Error ? cause.message : String(cause);

    return reply({
      content: [{ type: "text", text: `Error: ${errorText}` }],
      isError: true,
    });
  }
}

const server = createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.url === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("FotMob MCP server is running");
    return;
  }

  if (req.url !== "/mcp") {
    res.writeHead(404).end("Not found");
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" }).end("Method not allowed");
    return;
  }

  if (!MCP_TOKEN) {
    res.writeHead(503).end("MCP_TOKEN is not configured");
    return;
  }

  if (!authorized(req)) {
    res.writeHead(401, {
      "WWW-Authenticate": "Bearer",
    }).end("Unauthorized");
    return;
  }

  if (!req.headers["content-type"]?.includes("application/json")) {
    res.writeHead(415).end("Content-Type must be application/json");
    return;
  }

  let body = "";

  try {
    for await (const chunk of req) {
      body += chunk;

      if (Buffer.byteLength(body) > 1024 * 1024) {
        res.writeHead(413).end("Request too large");
        return;
      }
    }

    const message = JSON.parse(body);
    const result = await handle(message);

    if (result === null) {
      res.writeHead(202).end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });

    res.end(JSON.stringify(result));
  } catch {
    res.writeHead(400, {
      "Content-Type": "application/json",
    });

    res.end(JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32700,
        message: "Parse error",
      },
    }));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`FotMob MCP listening on port ${PORT}`);
});
