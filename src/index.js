const DEFAULT_THRESHOLD_GB = {
  mainland: 18,
  overseas: 180,
};

const ECS_API_VERSION = "2014-05-26";
const CDT_API_VERSION = "2021-08-13";
const API_TIMEOUT_MS = 15_000;

export default {
  async fetch() {
    // This project is schedule-only. Do not expose an HTTP control endpoint.
    return new Response("Not found", { status: 404 });
  },

  async scheduled(controller, env) {
    const runId = crypto.randomUUID();
    console.log(JSON.stringify({
      level: "info",
      event: "run.started",
      runId,
      cron: controller.cron,
      scheduledTime: new Date(controller.scheduledTime).toISOString(),
    }));

    try {
      await runKeepAlive(env, runId);
    } catch (error) {
      console.error(JSON.stringify({
        level: "error",
        event: "run.failed",
        runId,
        message: safeErrorMessage(error),
      }));
    }
  },
};

function safeErrorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function readConfig(env) {
  const accessKeyId = String(env.ALIYUN_ACCESS_KEY_ID || "").trim();
  const accessKeySecret = String(env.ALIYUN_ACCESS_KEY_SECRET || "").trim();
  const regionId = String(env.ALIYUN_REGION_ID || "").trim().toLowerCase();
  const instanceId = String(env.ALIYUN_ECS_INSTANCE_ID || "").trim();
  const scopeInput = String(env.CDT_TRAFFIC_SCOPE || "auto").trim().toLowerCase();
  const thresholdInput = String(env.CDT_TRAFFIC_THRESHOLD_GB || "AUTO").trim().toUpperCase();
  const stoppedMode = String(env.ECS_STOPPED_MODE || "StopCharging").trim();
  const actionsEnabled = String(env.ACTIONS_ENABLED || "false").trim().toLowerCase() === "true";

  if (!accessKeyId || !accessKeySecret) {
    throw new Error("Missing Cloudflare secrets: ALIYUN_ACCESS_KEY_ID and ALIYUN_ACCESS_KEY_SECRET.");
  }
  if (!/^[a-z0-9-]+$/.test(regionId)) {
    throw new Error("ALIYUN_REGION_ID is missing or invalid.");
  }
  if (!/^i-[a-zA-Z0-9-]+$/.test(instanceId)) {
    throw new Error("ALIYUN_ECS_INSTANCE_ID must be an ECS instance ID such as i-abc123.");
  }
  if (!["auto", "mainland", "overseas", "all"].includes(scopeInput)) {
    throw new Error("CDT_TRAFFIC_SCOPE must be auto, mainland, overseas, or all.");
  }
  if (!["StopCharging", "KeepCharging"].includes(stoppedMode)) {
    throw new Error("ECS_STOPPED_MODE must be StopCharging or KeepCharging.");
  }

  const trafficScope = scopeInput === "auto" ? inferTrafficScope(regionId) : scopeInput;
  let thresholdGB;
  if (thresholdInput === "AUTO") {
    thresholdGB = DEFAULT_THRESHOLD_GB[trafficScope] || 180;
  } else {
    thresholdGB = Number(thresholdInput);
    if (!Number.isFinite(thresholdGB) || thresholdGB <= 0) {
      throw new Error("CDT_TRAFFIC_THRESHOLD_GB must be AUTO or a positive number.");
    }
  }

  return {
    accessKeyId,
    accessKeySecret,
    regionId,
    instanceId,
    trafficScope,
    thresholdGB,
    stoppedMode,
    actionsEnabled,
  };
}

function inferTrafficScope(regionId) {
  // Hong Kong is outside mainland China for CDT free-quota grouping.
  return regionId.startsWith("cn-") && regionId !== "cn-hongkong"
    ? "mainland"
    : "overseas";
}

async function runKeepAlive(env, runId) {
  const config = readConfig(env);
  log("info", "config.loaded", {
    runId,
    regionId: config.regionId,
    instanceId: config.instanceId,
    trafficScope: config.trafficScope,
    thresholdGB: config.thresholdGB,
    stoppedMode: config.stoppedMode,
    actionsEnabled: config.actionsEnabled,
  });

  // Do not take action if either read fails. Treating an API error as zero
  // traffic could start an instance unexpectedly or defeat the safety limit.
  const traffic = await readCdtTraffic(config);
  const instance = await describeInstance(config);

  const atOrAboveLimit = traffic.usageGB >= config.thresholdGB;
  const desiredState = atOrAboveLimit ? "Stopped" : "Running";
  log("info", "decision.made", {
    runId,
    usageGB: round(traffic.usageGB, 3),
    trafficScope: config.trafficScope,
    thresholdGB: config.thresholdGB,
    instanceStatus: instance.Status,
    desiredState,
  });

  if (instance.Status === desiredState) {
    log("info", "instance.already_in_desired_state", { runId, status: instance.Status });
    return;
  }

  // Do not interrupt a transition or act on unfamiliar states.
  if (instance.Status !== "Running" && instance.Status !== "Stopped") {
    log("warn", "instance.state_not_actionable", { runId, status: instance.Status });
    return;
  }

  const action = desiredState === "Running" ? "start" : "stop";
  if (!config.actionsEnabled) {
    log("warn", "dry_run.action_not_sent", { runId, action, currentStatus: instance.Status });
    return;
  }

  const result = desiredState === "Running"
    ? await startInstance(config)
    : await stopInstance(config);

  log("info", "instance.action_sent", {
    runId,
    action,
    requestId: result.RequestId || null,
  });
}

async function readCdtTraffic(config) {
  const response = await callAliyunApi({
    endpoint: "cdt.aliyuncs.com",
    version: CDT_API_VERSION,
    action: "ListCdtInternetTraffic",
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
  });

  const rows = response.TrafficDetails;
  if (!Array.isArray(rows)) {
    throw new Error("CDT response did not contain TrafficDetails; no ECS action was taken.");
  }

  let usageBytes = 0;
  for (const row of rows) {
    const businessRegionId = String(row.BusinessRegionId || row.RegionId || "").toLowerCase();
    const traffic = Number(row.Traffic);
    if (!businessRegionId || !Number.isFinite(traffic) || traffic < 0) {
      throw new Error("CDT returned an unrecognized traffic row; no ECS action was taken.");
    }

    if (matchesTrafficScope(businessRegionId, config.trafficScope)) {
      usageBytes += traffic;
    }
  }

  return { usageGB: usageBytes / (1024 ** 3) };
}

function matchesTrafficScope(regionId, scope) {
  const isMainland = regionId.startsWith("cn-") && regionId !== "cn-hongkong";
  if (scope === "all") return true;
  if (scope === "mainland") return isMainland;
  return !isMainland;
}

async function describeInstance(config) {
  const response = await callAliyunApi({
    endpoint: ecsEndpoint(config.regionId),
    version: ECS_API_VERSION,
    action: "DescribeInstances",
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    extraParams: {
      RegionId: config.regionId,
      InstanceIds: JSON.stringify([config.instanceId]),
    },
  });

  const instances = response.Instances && response.Instances.Instance;
  if (!Array.isArray(instances) || instances.length !== 1) {
    throw new Error("ECS did not return exactly one matching instance; no ECS action was taken.");
  }
  return instances[0];
}

async function startInstance(config) {
  return callAliyunApi({
    endpoint: ecsEndpoint(config.regionId),
    version: ECS_API_VERSION,
    action: "StartInstance",
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    extraParams: {
      RegionId: config.regionId,
      InstanceId: config.instanceId,
    },
  });
}

async function stopInstance(config) {
  return callAliyunApi({
    endpoint: ecsEndpoint(config.regionId),
    version: ECS_API_VERSION,
    action: "StopInstance",
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    extraParams: {
      RegionId: config.regionId,
      InstanceId: config.instanceId,
      StoppedMode: config.stoppedMode,
      ForceStop: "false",
    },
  });
}

function ecsEndpoint(regionId) {
  return "ecs." + regionId + ".aliyuncs.com";
}

async function callAliyunApi({ endpoint, version, action, accessKeyId, accessKeySecret, extraParams = {} }) {
  const params = {
    Action: action,
    AccessKeyId: accessKeyId,
    Format: "JSON",
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: "1.0",
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    Version: version,
    ...extraParams,
  };
  params.Signature = await signRpcRequest(params, accessKeySecret);

  const query = Object.keys(params)
    .sort()
    .map((key) => percentEncode(key) + "=" + percentEncode(params[key]))
    .join("&");
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort("Aliyun API request timed out"), API_TIMEOUT_MS);

  let response;
  try {
    response = await fetch("https://" + endpoint + "/?" + query, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(action + " returned a non-JSON response (HTTP " + response.status + ").");
  }

  if (!response.ok || (payload.Code && payload.Code !== "200")) {
    const code = payload.Code || String(response.status);
    const message = payload.Message || payload.message || "Unknown Aliyun API error";
    throw new Error(action + " failed: " + code + " " + message);
  }
  return payload;
}

async function signRpcRequest(params, accessKeySecret) {
  const canonicalized = Object.keys(params)
    .sort()
    .map((key) => percentEncode(key) + "=" + percentEncode(params[key]))
    .join("&");
  const stringToSign = "GET&" + percentEncode("/") + "&" + percentEncode(canonicalized);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(accessKeySecret + "&"),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(stringToSign));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%7E/g, "~");
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function log(level, event, fields) {
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  });
  if (level === "error") console.error(entry);
  else if (level === "warn") console.warn(entry);
  else console.log(entry);
}
