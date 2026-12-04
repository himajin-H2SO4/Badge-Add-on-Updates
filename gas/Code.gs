function doGet(e) {
  return ContentService.createTextOutput("Badge Wiki Sync");
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error("リクエスト本文がありません。");
    }

    const payload = JSON.parse(e.postData.contents);
    const properties = PropertiesService.getScriptProperties();
    const savedSecret = properties.getProperty("GAS_WEBHOOK_SECRET");

    if (!savedSecret || !payload.secret || !constantTimeEquals(String(payload.secret),savedSecret)) {
      throw new Error("認証に失敗しました。");
    }

    if (payload.action === "ping") {
      return ContentService
        .createTextOutput(JSON.stringify({ok:true,message:"GAS webhook connection successful"}))
        .setMimeType(ContentService.MimeType.JSON);
    }

    const updates = validateUpdates(payload.updates);
    const result = syncAtwikiPage(updates);
    const latestResult = syncAtwikiLatestPage(updates);

    return ContentService
      .createTextOutput(JSON.stringify({
        ok:true,
        message:"更新履歴と最新バージョンを同期しました。",
        pageid:18,
        latestPageid:19,
        latestVersion:updates[0].version,
        versionCount:updates.length,
        etag:result.etag,
        latestEtag:latestResult.etag
      }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (error) {
    return ContentService
      .createTextOutput(JSON.stringify({
        ok:false,
        message:"同期エラー: " + error.message
      }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

function constantTimeEquals(a,b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function setupWebhookSecret() {
  const properties = PropertiesService.getScriptProperties();
  let secret = properties.getProperty("GAS_WEBHOOK_SECRET");

  if (!secret) {
    secret = Array.from({length:4},() => Utilities.getUuid().replace(/-/g,"")).join("");
    properties.setProperty("GAS_WEBHOOK_SECRET",secret);
  }

  Logger.log("GitHub Actions Secret GAS_WEBHOOK_SECRET:");
  Logger.log(secret);
  return secret;
}

function validateUpdates(updates) {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error("更新履歴が空、または配列ではありません。");
  }

  if (updates.length > 500) {
    throw new Error("更新履歴が多すぎます。");
  }

  const versions = new Set();

  for (const update of updates) {
    if (!update || typeof update !== "object") {
      throw new Error("更新履歴の形式が不正です。");
    }

    if (typeof update.version !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(update.version)) {
      throw new Error("バージョンの形式が不正です。");
    }

    if (versions.has(update.version)) {
      throw new Error("バージョンが重複しています: " + update.version);
    }

    versions.add(update.version);

    if (typeof update.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(update.date)) {
      throw new Error("日付の形式が不正です: " + update.version);
    }

    const date = new Date(update.date + "T00:00:00Z");

    if (isNaN(date.getTime()) || date.toISOString().slice(0,10) !== update.date) {
      throw new Error("存在しない日付です: " + update.version);
    }

    if (!Array.isArray(update.changes) || update.changes.length === 0 || update.changes.length > 100) {
      throw new Error("変更内容が空、または項目数が不正です: " + update.version);
    }

    for (const change of update.changes) {
      if (typeof change !== "string" || !change.trim() || change.length > 500) {
        throw new Error("変更内容の形式が不正です: " + update.version);
      }
    }
  }

  return updates;
}

function createWikiSource(updates) {
  let source = "*Badge Add-on 更新履歴\n";

  for (const update of updates) {
    source += "\n**v" + update.version + " (" + update.date + ")\n";

    for (const change of update.changes) {
      source += "- " + change.trim() + "\n";
    }
  }

  return source;
}

function createLatestWikiSource(update) {
  let source = "*Badge Add-on 最新バージョン\n";
  source += "\n**v" + update.version + " (" + update.date + ")\n";

  for (const change of update.changes) {
    source += "- " + change.trim() + "\n";
  }

  return source;
}

function syncAtwikiPage(updates) {
  const service = getAtwikiService();

  if (!service.hasAccess()) {
    throw new Error("atwiki OAuth認証が確認できません。");
  }

  const baseUrl = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/18";

  const getResponse = UrlFetchApp.fetch(baseUrl,{
    method:"get",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0"
    },
    muteHttpExceptions:true
  });

  const getStatus = getResponse.getResponseCode();
  const getText = getResponse.getContentText();

  if (getStatus !== 200) {
    throw new Error("wikiページ取得失敗 HTTP " + getStatus + ": " + getText);
  }

  const page = JSON.parse(getText);

  if (page.pageid !== 18 || !page.etag) {
    throw new Error("対象ページまたはETagを確認できません。");
  }

  const body = createWikiSource(updates);
  const idempotencyKey = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256,
      JSON.stringify(updates)
    )
  ).replace(/=+$/,"");

  const putResponse = UrlFetchApp.fetch(baseUrl,{
    method:"put",
    contentType:"application/json",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0",
      "If-Match":page.etag,
      "Idempotency-Key":idempotencyKey
    },
    payload:JSON.stringify({body:body}),
    muteHttpExceptions:true
  });

  const putStatus = putResponse.getResponseCode();
  const putText = putResponse.getContentText();

  if (putStatus !== 200) {
    throw new Error("wikiページ更新失敗 HTTP " + putStatus + ": " + putText);
  }

  const result = JSON.parse(putText);

  if (!result.data || result.data.pageid !== 18) {
    throw new Error("更新結果を確認できません。");
  }

  return result.data;
}

function syncAtwikiLatestPage(updates) {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error("最新バージョンを取得できません。");
  }

  const latest = updates[0];
  const service = getAtwikiService();

  if (!service.hasAccess()) {
    throw new Error("atwiki OAuth認証が確認できません。");
  }

  const baseUrl = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/19";

  const getResponse = UrlFetchApp.fetch(baseUrl,{
    method:"get",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0"
    },
    muteHttpExceptions:true
  });

  const getStatus = getResponse.getResponseCode();
  const getText = getResponse.getContentText();

  if (getStatus !== 200) {
    throw new Error("最新バージョンページ取得失敗 HTTP " + getStatus + ": " + getText);
  }

  const page = JSON.parse(getText);

  if (page.pageid !== 19 || !page.etag) {
    throw new Error("ページ19またはETagを確認できません。");
  }

  const body = createLatestWikiSource(latest);
  const idempotencyKey = Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256,
      JSON.stringify(latest)
    )
  ).replace(/=+$/,"");

  const putResponse = UrlFetchApp.fetch(baseUrl,{
    method:"put",
    contentType:"application/json",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0",
      "If-Match":page.etag,
      "Idempotency-Key":idempotencyKey
    },
    payload:JSON.stringify({body:body}),
    muteHttpExceptions:true
  });

  const putStatus = putResponse.getResponseCode();
  const putText = putResponse.getContentText();

  if (putStatus !== 200) {
    throw new Error("最新バージョンページ更新失敗 HTTP " + putStatus + ": " + putText);
  }

  const result = JSON.parse(putText);

  if (!result.data || result.data.pageid !== 19) {
    throw new Error("ページ19の更新結果を確認できません。");
  }

  return result.data;
}

function getAtwikiService() {
  const properties = PropertiesService.getScriptProperties();
  const clientId = properties.getProperty("ATWIKI_CLIENT_ID");
  const clientSecret = properties.getProperty("ATWIKI_CLIENT_SECRET");
  const redirectUri = properties.getProperty("ATWIKI_REDIRECT_URI");

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("OAuth認証情報が不足しています。スクリプトプロパティを確認してください。");
  }

  const basicAuth = Utilities.base64Encode(clientId + ":" + clientSecret);

  return OAuth2.createService("atwiki")
    .setAuthorizationBaseUrl("https://auth.atwiki.jp/oauth2/auth")
    .setTokenUrl("https://auth.atwiki.jp/oauth2/token")
    .setClientId(clientId)
    .setClientSecret(clientSecret)
    .setCallbackFunction("authCallback")
    .setPropertyStore(properties)
    .setScope("wiki:read wiki:write offline_access")
    .setParam("audience","https://w.atwiki.jp/_api/v1")
    .setRedirectUri(redirectUri)
    .setTokenHeaders({
      Authorization:"Basic " + basicAuth
    })
    .setTokenPayloadHandler(function(payload) {
      delete payload.client_id;
      delete payload.client_secret;
      return payload;
    })
    .setLock(LockService.getScriptLock());
}

function authCallback(request) {
  const service = getAtwikiService();
  const authorized = service.handleCallback(request);

  if (authorized) {
    return HtmlService.createHtmlOutput("atwiki OAuth認証に成功しました。");
  }

  return HtmlService.createHtmlOutput("OAuth認証がキャンセルされました。");
}

function checkAtwikiAuthorization() {
  const service = getAtwikiService();

  if (service.hasAccess()) {
    Logger.log("atwiki OAuth認証済み");
    return true;
  }

  Logger.log("atwiki OAuth未認証");
  return false;
}

function testAtwikiPageRead() {
  const service = getAtwikiService();

  if (!service.hasAccess()) {
    throw new Error("OAuth認証が確認できません。");
  }

  const url = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/18";
  const response = UrlFetchApp.fetch(url,{
    method:"get",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0"
    },
    muteHttpExceptions:true
  });

  const status = response.getResponseCode();
  const responseText = response.getContentText();

  Logger.log("HTTPステータス: " + status);

  if (status !== 200) {
    Logger.log("APIエラー内容: " + responseText);
    throw new Error("ページ取得に失敗しました。HTTP " + status);
  }

  const data = JSON.parse(responseText);

  Logger.log("取得データ:");
  Logger.log(JSON.stringify(data,null,2));

  return data;
}

function testAtwikiLatestPageRead() {
  const service = getAtwikiService();

  if (!service.hasAccess()) {
    throw new Error("OAuth認証が確認できません。");
  }

  const url = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/19";
  const response = UrlFetchApp.fetch(url,{
    method:"get",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0"
    },
    muteHttpExceptions:true
  });

  const status = response.getResponseCode();
  const responseText = response.getContentText();

  Logger.log("HTTPステータス: " + status);

  if (status !== 200) {
    Logger.log("APIエラー内容: " + responseText);
    throw new Error("最新バージョンページ取得に失敗しました。HTTP " + status);
  }

  const data = JSON.parse(responseText);

  Logger.log("取得データ:");
  Logger.log(JSON.stringify(data,null,2));

  return data;
}