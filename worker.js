const MAX_VIDEO_BYTES = 90 * 1024 * 1024; // Stay below the 100 MB request-body limit.

// 許可するオリジンを追加してください（開発時は localhost も必要に応じて残せます）
const ALLOWED_ORIGINS = [
  "https://dango53.github.io",
  "http://localhost:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
];

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const isAllowed = ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": isAllowed ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-File-Name, X-Mime-Type, X-File-Size",
    "Vary": "Origin",
  };
}

function isOriginAllowed(request) {
  const origin = request.headers.get("Origin");
  // Origin ヘッダがないサーバー間・curl 等を弾きたい場合は !origin を false にしてください
  if (!origin) return true;
  return ALLOWED_ORIGINS.includes(origin);
}

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getErrorMessage(err, fallback) {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

export default {
  async fetch(request, env) {
    const corsHeaders = getCorsHeaders(request);

    if (!isOriginAllowed(request)) {
      return jsonResponse({ error: { message: "許可されていないオリジンからのリクエストです。" } }, 403, corsHeaders);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: { message: "POSTリクエストのみ対応しています。" } }, 405, corsHeaders);
    }

    const url = new URL(request.url);
    const modeParam = url.searchParams.get("mode");

    try {
      // Forward the raw request stream so the browser never contacts Google's upload host.
      if (modeParam === "proxy_video_upload") {
        if (!env.GEMINI_API_KEY) {
          return jsonResponse({ error: { message: "WorkerにGEMINI_API_KEYが設定されていません。" } }, 500, corsHeaders);
        }

        const mimeType = request.headers.get("X-Mime-Type") || "video/mp4";
        const encodedName = request.headers.get("X-File-Name") || "video.mp4";
        const fileSize = Number(request.headers.get("X-File-Size") || 0);
        let displayName;
        try {
          displayName = decodeURIComponent(encodedName).slice(0, 255);
        } catch (_) {
          return jsonResponse({ error: { message: "動画ファイル名を読み取れませんでした。" } }, 400, corsHeaders);
        }

        if (!mimeType.startsWith("video/")) {
          return jsonResponse({ error: { message: "動画ファイル（video/*）のみ対応しています。" } }, 400, corsHeaders);
        }
        if (!Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > MAX_VIDEO_BYTES) {
          return jsonResponse(
            { error: { message: "ファイルサイズが不正、またはWorker経由の上限（90 MiB）を超えています。" } },
            413,
            corsHeaders
          );
        }
        if (!request.body) {
          return jsonResponse({ error: { message: "動画データがありません。" } }, 400, corsHeaders);
        }

        const startRes = await fetch(
          `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
          {
            method: "POST",
            headers: {
              "X-Goog-Upload-Protocol": "resumable",
              "X-Goog-Upload-Command": "start",
              "X-Goog-Upload-Header-Content-Length": String(fileSize),
              "X-Goog-Upload-Header-Content-Type": mimeType,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ file: { display_name: displayName } }),
          }
        );

        if (!startRes.ok) {
          const errorText = await startRes.text();
          return jsonResponse(
            { error: { message: `Geminiアップロードの開始に失敗しました（HTTP ${startRes.status}）: ${errorText}` } },
            startRes.status,
            corsHeaders
          );
        }

        const uploadUrl = startRes.headers.get("X-Goog-Upload-URL");
        if (!uploadUrl) {
          return jsonResponse({ error: { message: "GeminiのアップロードURLを取得できませんでした。" } }, 502, corsHeaders);
        }

        const uploadRes = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            "Content-Length": String(fileSize),
            "X-Goog-Upload-Offset": "0",
            "X-Goog-Upload-Command": "upload, finalize",
          },
          body: request.body,
        });
        const uploadText = await uploadRes.text();
        let uploadData;
        try {
          uploadData = JSON.parse(uploadText);
        } catch (_) {
          return jsonResponse(
            { error: { message: `GeminiがJSON以外の応答を返しました（HTTP ${uploadRes.status}）: ${uploadText.slice(0, 300)}` } },
            uploadRes.ok ? 502 : uploadRes.status,
            corsHeaders
          );
        }

        if (!uploadRes.ok || uploadData.error) {
          const errorMessage = uploadData.error?.message || uploadData.error || uploadText;
          return jsonResponse(
            { error: { message: `Gemini動画アップロードに失敗しました（HTTP ${uploadRes.status}）: ${String(errorMessage)}` } },
            uploadRes.status || 502,
            corsHeaders
          );
        }

        const uploadedFile = uploadData.file || uploadData;
        if (!uploadedFile.name) {
          return jsonResponse({ error: { message: "Geminiから動画のリソース名が返りませんでした。" } }, 502, corsHeaders);
        }

        return jsonResponse(
          {
            name: uploadedFile.name,
            mimeType: uploadedFile.mimeType || mimeType,
            state: uploadedFile.state || "PROCESSING",
          },
          200,
          corsHeaders
        );
      }

      // --- 1. 動画アップロード開始（Resumable Upload URL 発行） ---
      if (modeParam === "init_video_upload") {
        if (!env.GEMINI_API_KEY) {
          return jsonResponse({ error: { message: "WorkerにGEMINI_API_KEYが設定されていません。" } }, 500, corsHeaders);
        }

        const body = await request.json();
        const fileName = String(body.fileName || "video.mp4").slice(0, 255);
        const mimeType = String(body.mimeType || "video/mp4").trim() || "video/mp4";
        const fileSize = Number(body.fileSize || 0);

        if (!mimeType.startsWith("video/")) {
          return jsonResponse({ error: { message: "動画ファイル（video/*）のみ対応しています。" } }, 400, corsHeaders);
        }

        if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_VIDEO_BYTES) {
          return jsonResponse(
            { error: { message: "ファイルサイズが不正、または上限（90 MiB）を超えています。" } },
            413,
            corsHeaders
          );
        }

        const startRes = await fetch(
          `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
          {
            method: "POST",
            headers: {
              "X-Goog-Upload-Protocol": "resumable",
              "X-Goog-Upload-Command": "start",
              "X-Goog-Upload-Header-Content-Length": String(fileSize),
              "X-Goog-Upload-Header-Content-Type": mimeType,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              file: { display_name: fileName },
            }),
          }
        );

        if (!startRes.ok) {
          const errText = await startRes.text();
          return jsonResponse(
            { error: { message: `Gemini アップロード開始に失敗しました (${startRes.status}): ${errText}` } },
            startRes.status,
            corsHeaders
          );
        }

        const uploadUrl = startRes.headers.get("X-Goog-Upload-URL");
        if (!uploadUrl) {
          return jsonResponse({ error: { message: "uploadUrl を取得できませんでした。" } }, 502, corsHeaders);
        }

        return jsonResponse({ uploadUrl }, 200, corsHeaders);
      }

      // --- 2. 動画処理完了（ACTIVE）待ち＆ fileUri 取得 ---
      if (modeParam === "wait_video_active") {
        if (!env.GEMINI_API_KEY) {
          return jsonResponse({ error: { message: "WorkerにGEMINI_API_KEYが設定されていません。" } }, 500, corsHeaders);
        }

        const body = await request.json();
        const resourceName = String(body.name || "").trim();
        if (!resourceName) {
          return jsonResponse({ error: { message: "ファイルリソース名（name）が指定されていません。" } }, 400, corsHeaders);
        }

        const normalizedName = resourceName.startsWith("files/") ? resourceName : `files/${resourceName}`;
        const metaUrl = `https://generativelanguage.googleapis.com/v1beta/${normalizedName}?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

        const maxAttempts = 40; // 2秒 × 40回 = 最大約80秒
        for (let i = 0; i < maxAttempts; i++) {
          const metaRes = await fetch(metaUrl, { method: "GET" });
          const metaData = await metaRes.json().catch(() => ({}));

          if (!metaRes.ok) {
            return jsonResponse(
              { error: { message: `ファイル状態の確認に失敗しました (${metaRes.status})` } },
              metaRes.status,
              corsHeaders
            );
          }

          const fileObj = metaData.file || metaData;
          const state = fileObj.state;

          if (state === "ACTIVE") {
            return jsonResponse(
              {
                fileUri: fileObj.uri,
                mimeType: fileObj.mimeType || body.mimeType || "video/mp4",
                name: fileObj.name || normalizedName,
                state,
              },
              200,
              corsHeaders
            );
          }

          if (state === "FAILED") {
            const reason = fileObj.error?.message || "Gemini 側の動画処理に失敗しました。";
            return jsonResponse({ error: { message: reason } }, 400, corsHeaders);
          }

          await new Promise((r) => setTimeout(r, 2000));
        }

        return jsonResponse(
          { error: { message: "動画の処理待ちがタイムアウトしました。少し時間をおいて再度お試しください。" } },
          504,
          corsHeaders
        );
      }

      // --- 3. JSONリクエスト処理 ---
      const body = await request.json();
      const bodyMode = body?.mode;

      // ① 画像生成モード（Workers AI）
      if (bodyMode === "image") {
        if (!env.AI) {
          return jsonResponse({ error: { message: "WorkerにAIバインディングが設定されていません。" } }, 500, corsHeaders);
        }

        const prompt = body.prompt || "a cute cat";
        const model = body.imageModel || "@cf/black-forest-labs/flux-1-schnell";

        let aiResponse;
        if (model.includes("flux-2")) {
          const form = new FormData();
          form.append("prompt", prompt);
          form.append("width", "768");
          form.append("height", "768");

          const formResponse = new Response(form);
          aiResponse = await env.AI.run(model, {
            multipart: {
              body: formResponse.body,
              contentType: formResponse.headers.get("content-type"),
            },
          });
        } else {
          aiResponse = await env.AI.run(model, { prompt });
        }

        if (aiResponse && typeof aiResponse === "object" && aiResponse.image) {
          return jsonResponse({ imageBase64: aiResponse.image }, 200, corsHeaders);
        }

        const arrayBuffer = await new Response(aiResponse).arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        let binary = "";
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        return jsonResponse({ imageBase64: btoa(binary) }, 200, corsHeaders);
      }

      // ② ゲーム作成モード（Groq API）
      if (bodyMode === "game_groq") {
        if (!env.GROQ_API_KEY) {
          return jsonResponse({ error: { message: "WorkerにGROQ_API_KEYが設定されていません。" } }, 500, corsHeaders);
        }

        const groqModel = body.model || "qwen/qwen3.8-27b";
        const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.GROQ_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: groqModel,
            messages: [
              { role: "system", content: body.systemPrompt || "" },
              { role: "user", content: body.userPrompt || "" },
            ],
            temperature: 0.4,
            max_completion_tokens: 1000,
          }),
        });

        const groqData = await groqResponse.json().catch(() => ({}));
        return jsonResponse(groqData, groqResponse.status, corsHeaders);
      }

      // ③ ゲーム作成モード（OpenRouter API）
      if (bodyMode === "game_openrouter") {
        if (!env.OPENROUTER_API_KEY) {
          return jsonResponse({ error: { message: "WorkerにOPENROUTER_API_KEYが設定されていません。" } }, 500, corsHeaders);
        }

        const orModel = body.model || "openrouter/free";
        const orResponse = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://astral-studio.local",
            "X-Title": "Astral AI Game Studio",
          },
          body: JSON.stringify({
            model: orModel,
            messages: [
              { role: "system", content: body.systemPrompt || "" },
              { role: "user", content: body.userPrompt || "" },
            ],
            temperature: 0.4,
          }),
        });

        const rawOrText = await orResponse.text();
        let orData;
        try {
          orData = JSON.parse(rawOrText);
        } catch (_) {
          return jsonResponse(
            {
              error: {
                message: `OpenRouterからJSON以外の応答が返りました（HTTP ${orResponse.status}）: ${rawOrText.slice(0, 120)}`,
              },
            },
            orResponse.ok ? 502 : orResponse.status,
            corsHeaders
          );
        }

        return jsonResponse(orData, orResponse.status, corsHeaders);
      }

      // ④ 通常チャット・ゲーム・音楽生成モード（Gemini API 中継）
      if (bodyMode === undefined || bodyMode === null || bodyMode === "gemini" || bodyMode === "chat" || bodyMode === "music") {
        if (!env.GEMINI_API_KEY) {
          return jsonResponse({ error: { message: "WorkerにGEMINI_API_KEYが設定されていません。" } }, 500, corsHeaders);
        }
        if (!body.payload || typeof body.payload !== "object") {
          return jsonResponse({ error: { message: "payload が指定されていません。" } }, 400, corsHeaders);
        }

        const geminiModel = body.model || "gemini-2.5-flash";
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

        const geminiResponse = await fetch(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body.payload),
        });

        const data = await geminiResponse.json().catch(() => ({}));
        return jsonResponse(data, geminiResponse.status, corsHeaders);
      }

      return jsonResponse({ error: { message: `未対応のmodeです: ${String(bodyMode)}` } }, 400, corsHeaders);
    } catch (err) {
      return jsonResponse(
        { error: { message: getErrorMessage(err, "予期しないサーバーエラーが発生しました。") } },
        500,
        corsHeaders
      );
    }
  },
};