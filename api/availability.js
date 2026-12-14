import { readWithRetry, isTransientReadFailure } from "../lib/supabase-read-retry.js";
import crypto from "node:crypto";
import {
  createClient,
} from "@supabase/supabase-js";

const COOKIE_NAME =
  "pickel_lab_session";

const SESSION_PURPOSE =
  "pickel-lab-schedule";

const supabaseUrl =
  process.env.SUPABASE_URL;

const supabaseSecretKey =
  process.env.SUPABASE_SECRET_KEY;

const sessionSecret =
  process.env.SESSION_SECRET;

const database = supabaseUrl && supabaseSecretKey ?
  createClient(
    supabaseUrl,
    supabaseSecretKey,
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    }
  ) : null;

const VALID_STATUSES =
  new Set([
    "green",
    "yellow",
    "red",
  ]);

export default async function handler(
  request,
  response
) {
  setSecurityHeaders(response);

  if (
    !supabaseUrl ||
    !supabaseSecretKey ||
    !sessionSecret
  ) {
    return response
      .status(500)
      .json({
        error:
          "Availability service is not configured.",
      });
  }

  if (
    !verifyRequestSession(
      request
    )
  ) {
    return response
      .status(401)
      .json({
        error:
          "Authentication required.",
      });
  }

  if (
    request.method === "GET"
  ) {
    return handleGet(
      request, response
    );
  }

  if (
    request.method === "POST"
  ) {
    const action = request.body?.action ?? "save";
    if (action === "restore") return response.status(409).json({error:"Reload the page before restoring an archive. Restore now removes the selected archive."});
    if (action === "archive" || action === "restore_move") return handleArchiveAction(request, response);
    if (action !== "save") return response.status(400).json({error:"Invalid operation."});
    return handleSave(
      request,
      response
    );
  }

  response.setHeader(
    "Allow",
    "GET, POST"
  );

  return response
    .status(405)
    .json({
      error:
        "Method not allowed.",
    });
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function rpcError(response,error) {
  console.error("Availability operation failed:",error.code,error.message);
  if (error.code === "P0001") return response.status(409).json({error:error.message});
  if (error.code === "23505") return response.status(409).json({error:"That archive name already exists. Choose another name."});
  if (error.code === "22023") return response.status(400).json({error:"Invalid availability operation."});
  return response.status(503).json({error:"Availability service is temporarily unavailable. Please try again."});
}
async function handleGet(request,response) {
  const archiveId = request.query?.archive;
  if (archiveId !== undefined && (typeof archiveId !== "string" || !UUID_PATTERN.test(archiveId))) {
    return response.status(400).json({error:"Invalid archive ID."});
  }
  const {data,error,status} = await readWithRetry(() => database.rpc("availability_archive_operation", {
    p_action:"read", p_archive_id:archiveId ?? null
  }), "availability.read");
  if (isTransientReadFailure({error,status})) {
    response.setHeader("Retry-After", "10");
    return response.status(503).json({error:"Database connection temporarily unavailable. Please refresh shortly."});
  }
  if(error) return rpcError(response,error);
  const slots = Array.isArray(data?.slots) ? data.slots : [];
  const members =
    [
      ...new Set(
        slots.map(
          item =>
            item.person_name
        )
      ),
    ].sort(
      (first, second) =>
        first.localeCompare(
          second
        )
    );

  const memberUpdatedAt = {};

  let lastUpdatedAt = null;

  for (
    const slot
    of slots
  ) {
    if (!slot.updated_at) {
      continue;
    }

    const timestamp =
      new Date(
        slot.updated_at
      );

    if (
      Number.isNaN(
        timestamp.getTime()
      )
    ) {
      continue;
    }

    const currentMemberTime =
      memberUpdatedAt[
        slot.person_name
      ];

    if (
      !currentMemberTime ||
      timestamp >
        new Date(
          currentMemberTime
        )
    ) {
      memberUpdatedAt[
        slot.person_name
      ] =
        timestamp.toISOString();
    }

    if (
      !lastUpdatedAt ||
      timestamp >
        new Date(
          lastUpdatedAt
        )
    ) {
      lastUpdatedAt =
        timestamp.toISOString();
    }
  }

  return response
    .status(200)
    .json({
      members,
      slots,
      revision: data.revision,
      archives: data.archives,
      archive_id: data.archive_id,
      archive_name: data.archive_name,
      last_updated_at:
        lastUpdatedAt,
      member_updated_at:
        memberUpdatedAt,
    });
}

async function handleSave(
  request,
  response
) {
  const personName =
    normalizeName(
      request.body?.person_name
    );

  const slots =
    Array.isArray(
      request.body?.slots
    )
      ? request.body.slots
      : null;

  if (
    !personName ||
    personName.length > 50
  ) {
    return response
      .status(400)
      .json({
        error:
          "A valid name is required.",
      });
  }

  if (!slots) {
    return response
      .status(400)
      .json({
        error:
          "Invalid availability data.",
      });
  }

  const normalizedSlots = [];

  for (
    const slot
    of slots
  ) {
    const weekday =
      Number(
        slot.weekday
      );

    const slotIndex =
      Number(
        slot.slot_index
      );

    const status =
      slot.status;

    if (
      !Number.isInteger(
        weekday
      ) ||
      weekday < 1 ||
      weekday > 5 ||
      !Number.isInteger(
        slotIndex
      ) ||
      slotIndex < 0 ||
      slotIndex > 15 ||
      !VALID_STATUSES.has(
        status
      )
    ) {
      return response
        .status(400)
        .json({
          error:
            "Invalid availability slot.",
        });
    }

    normalizedSlots.push({
      person_name:
        personName,

      weekday,

      slot_index:
        slotIndex,

      status,

      updated_at:
        new Date()
          .toISOString(),
    });
  }

  if (!validRevision(request.body?.revision)) return response.status(409).json({error:"Reload the page before saving availability."});
  const {data,error} = await database.rpc("availability_archive_operation", {
    p_action:"save",p_revision:request.body.revision,p_name:personName,p_slots:normalizedSlots
  });
  if(error) return rpcError(response,error);
  return response.status(200).json(data);
}

async function handleArchiveAction(request,response) {
  const {action,revision,archive_id,confirmation} = request.body;
  if (!validRevision(revision)) return response.status(409).json({error:"Reload the page before changing archives."});
  const args = {p_action:action,p_revision:revision};
  if (action === "archive") {
    const name = typeof request.body.name === "string" ? request.body.name.trim() : "";
    if (!name || name.length > 100) return response.status(400).json({error:"Enter an archive name of 1 to 100 characters."});
    args.p_name = name;
  } else {
    if (typeof archive_id !== "string" || !UUID_PATTERN.test(archive_id) || confirmation !== "OVERWRITE CURRENT") {
      return response.status(400).json({error:"Enter OVERWRITE CURRENT exactly to confirm."});
    }
    args.p_archive_id = archive_id;
    args.p_confirmation = confirmation;
  }
  const {data,error} = await database.rpc("availability_archive_operation",args);
  if(error) return rpcError(response,error);
  return response.status(200).json(data);
}

function normalizeName(
  value
) {
  if (
    typeof value !== "string"
  ) {
    return "";
  }

  return value
    .trim()
    .replace(
      /\s+/g,
      " "
    )
    .replace(
      /[<>]/g,
      ""
    );
}

function verifyRequestSession(
  request
) {
  const cookies =
    parseCookies(
      request.headers.cookie ?? ""
    );

  return verifySessionToken(
    cookies[COOKIE_NAME]
  );
}

function verifySessionToken(
  token
) {
  if (
    typeof token !== "string"
  ) {
    return false;
  }

  const parts =
    token.split(".");

  if (
    parts.length !== 2
  ) {
    return false;
  }

  const [
    payloadText,
    suppliedSignature,
  ] = parts;

  const expectedSignature =
    crypto
      .createHmac(
        "sha256",
        sessionSecret
      )
      .update(
        payloadText
      )
      .digest(
        "base64url"
      );

  if (
    !safeEqual(
      suppliedSignature,
      expectedSignature
    )
  ) {
    return false;
  }

  try {
    const payload =
      JSON.parse(
        Buffer
          .from(
            payloadText,
            "base64url"
          )
          .toString(
            "utf8"
          )
      );

    return (
      payload.purpose ===
        SESSION_PURPOSE &&
      Number.isInteger(
        payload.exp
      ) &&
      payload.exp >
        Math.floor(
          Date.now() / 1000
        )
    );
  } catch {
    return false;
  }
}

function parseCookies(
  header
) {
  const result = {};

  for (
    const item
    of String(
      header
    ).split(";")
  ) {
    const separator =
      item.indexOf("=");

    if (
      separator < 0
    ) {
      continue;
    }

    const name =
      item
        .slice(
          0,
          separator
        )
        .trim();

    const value =
      item
        .slice(
          separator + 1
        )
        .trim();

    if (name) {
      result[name] =
        value;
    }
  }

  return result;
}

function safeEqual(
  first,
  second
) {
  const firstBuffer =
    Buffer.from(
      String(first)
    );

  const secondBuffer =
    Buffer.from(
      String(second)
    );

  if (
    firstBuffer.length !==
    secondBuffer.length
  ) {
    return false;
  }

  return crypto.timingSafeEqual(
    firstBuffer,
    secondBuffer
  );
}

function setSecurityHeaders(
  response
) {
  response.setHeader(
    "Cache-Control",
    "no-store"
  );

  response.setHeader(
    "X-Content-Type-Options",
    "nosniff"
  );
}