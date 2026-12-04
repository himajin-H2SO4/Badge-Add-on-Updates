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


function loadWikiInstructions() {
  const url = "https://raw.githubusercontent.com/himajin-H2SO4/Badge-Add-on-Updates/main/wiki-instructions.json";
  const response = UrlFetchApp.fetch(url,{
    method:"get",
    headers:{
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0"
    },
    muteHttpExceptions:true
  });

  const status = response.getResponseCode();

  if (status !== 200) {
    throw new Error("GitHub設定ファイル取得失敗 HTTP " + status);
  }

  let config;

  try {
    config = JSON.parse(response.getContentText());
  } catch (error) {
    throw new Error("wiki-instructions.jsonのJSON形式が不正です: " + error.message);
  }

  validateWikiInstructions(config);
  return config;
}

function validateWikiInstructions(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Wiki設定の形式が不正です。");
  }

  if (config.schema_version !== 1) {
    throw new Error("未対応のschema_versionです。");
  }

  if (typeof config.enabled !== "boolean") {
    throw new Error("enabledはtrueまたはfalseで指定してください。");
  }

  if (!config.source || config.source.github !== true || config.source.wiki !== true || config.source.compare_both !== true) {
    throw new Error("source設定が不正です。");
  }

  if (!config.target || config.target.type !== "badge_pages" || config.target.action !== "create_missing_only") {
    throw new Error("target設定が不正です。");
  }

  if (!config.template || config.template.page_name !== "バッジ解説テンプレート" || config.template.page_id !== 23) {
    throw new Error("テンプレート設定が不正です。");
  }

  const requiredRules = [
    "only_process_listed_badges",
    "never_guess_unknown_information",
    "skip_when_information_is_insufficient",
    "never_overwrite_existing_pages",
    "preserve_template_structure"
  ];

  if (!config.rules || typeof config.rules !== "object") {
    throw new Error("rules設定がありません。");
  }

  for (const rule of requiredRules) {
    if (config.rules[rule] !== true) {
      throw new Error("必須ルールが有効になっていません: " + rule);
    }
  }

  if (!Array.isArray(config.badges)) {
    throw new Error("badgesは配列で指定してください。");
  }

  if (config.badges.length > 200) {
    throw new Error("登録できるバッジ数の上限を超えています。");
  }

  return true;
}

function testLoadWikiInstructions() {
  const config = loadWikiInstructions();

  const result = {
    ok:true,
    enabled:config.enabled,
    schema_version:config.schema_version,
    template_page_id:config.template.page_id,
    badge_count:config.badges.length,
    page_creation_performed:false,
    message:"GitHubのWiki設定を正常に読み込みました。Wikiページの作成・編集は行っていません。"
  };

  Logger.log(JSON.stringify(result,null,2));
  return result;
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

function getAllAtwikiPages(service) {
  const baseUrl = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages";
  const pages = [];
  let cursor = null;
  let pageCount = 0;

  do {
    let url = baseUrl + "?limit=100";
    if (cursor) url += "&cursor=" + encodeURIComponent(cursor);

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

    if (status !== 200) {
      throw new Error("Wikiページ一覧取得失敗 HTTP " + status + ": " + responseText);
    }

    const data = JSON.parse(responseText);

    if (!Array.isArray(data.items)) {
      throw new Error("Wikiページ一覧の形式が不正です。");
    }

    pages.push(...data.items);
    cursor = data.next_cursor ?? null;
    pageCount++;

    if (pageCount > 100) {
      throw new Error("ページ一覧の取得回数が上限を超えました。");
    }
  } while (cursor);

  return pages;
}

function getBadgeCategoryDescription(badge) {
  const descriptions = {
    play:"累計プレイ時間に応じて獲得できるバッジです。",
    days:"連続してサーバーに参加した日数に応じて獲得できるバッジです。",
    place:"ブロックの設置数に応じて獲得できるバッジです。",
    move:"累計移動距離に応じて獲得できるバッジです。",
    stamp:"スタンプの収集数に応じて獲得できるバッジです。",
    secret:"隠しコマンドの発見数に応じて獲得できるバッジです。",
    bread:"対象となるパンの種類を集めることで獲得できるバッジです。",
    xmas:"クリスマスイベントに関連するバッジです。",
    bug:"承認された不具合報告の件数に応じて獲得できるバッジです。",
    collect:"コレクター系バッジを除く獲得バッジ数に応じて獲得できるバッジです。",
    admin:"サーバーの運営権限やテスト参加者の登録に関連するバッジです。",
    idea:"採用されたバッジ案の件数に応じて獲得できるバッジです。",
    grief:"承認された荒らし通報の件数に応じて獲得できるバッジです。",
    discord:"Discordアカウントとの連携に関するバッジです。",
    misc:"特定の条件を満たすことで獲得できるバッジです。"
  };
  return descriptions[badge.category] || null;
}

function buildBadgePageSource(templateSource,badge,relatedBadges) {
  const description = getBadgeCategoryDescription(badge);
  if (!description) throw new Error("概要を作成できないカテゴリです: " + badge.id);
  if (!badge.condition || !badge.condition.trim()) throw new Error("入手条件がありません: " + badge.id);
  const related = relatedBadges
    .filter(item => item.id !== badge.id)
    .map(item => "- [[" + item.name + "]]")
    .join("\n");
  let source = removeNotesSectionFromSource(String(templateSource)).source.replace(/\r\n/g,"\n");
  const replacements = [
    ["*バッジ名","*" + badge.name],
    ["アイコン画像【画像URLを記入。使用しない場合は削除】\n",""],
    ["(概要)",description],
    ["(入手条件)\n(複数ある場合は箇条書き)",badge.condition + "。"],
    ["(ある場合はコツ 基本管理者が記述する)",""],
    ["(関連バッジのリンク)",related]
  ];
  for (const [before,after] of replacements) {
    if (!source.includes(before)) throw new Error("テンプレート内に置換対象がありません: " + before);
    source = source.replace(before,after);
  }
  return source;
}


function getExistingBadgePageUpdatePlan() {
  const config = loadWikiInstructions();
  if (!config.enabled) throw new Error("Wiki自動処理が無効になっています。");
  const badges = config.badges.filter(badge =>
    badge &&
    typeof badge.id === "string" &&
    typeof badge.name === "string" &&
    typeof badge.category === "string" &&
    badge.hidden === false &&
    badge.category !== "play"
  );
  if (badges.length === 0) throw new Error("更新対象のバッジがありません。");
  const service = getAtwikiService();
  if (!service.hasAccess()) throw new Error("atwiki OAuth認証が確認できません。");
  const pages = getAllAtwikiPages(service);
  const pageMap = new Map(pages.map(page => [page.pagename,page]));
  const plan = [];
  for (const badge of badges) {
    const listedPage = pageMap.get(badge.name);
    if (!listedPage || typeof listedPage.pageid !== "number") {
      plan.push({id:badge.id,name:badge.name,category:badge.category,status:"page_not_found"});
      continue;
    }
    const url = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/" + listedPage.pageid;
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
    if (status !== 200) {
      plan.push({id:badge.id,name:badge.name,category:badge.category,pageid:listedPage.pageid,status:"read_failed",detail:"HTTP " + status + ": " + responseText});
      continue;
    }
    const page = JSON.parse(responseText);
    if (page.pageid !== listedPage.pageid || typeof page.source !== "string" || !page.etag) {
      plan.push({id:badge.id,name:badge.name,category:badge.category,pageid:listedPage.pageid,status:"invalid_page_data"});
      continue;
    }
    const source = page.source.replace(/\r\n/g,"\n");
    const expectedHeading = "*" + badge.name;
    const leadingTrimmedSource = source.replace(/^(?:[\\t ]*\\n)+/,"");
    const lines = leadingTrimmedSource.split("\n");
    const hasRemovableHeading = lines[0] === expectedHeading && lines[1] === "----";
    const firstLine = lines[0].trim();
    const alreadyInRequestedFormat = firstLine === "### 概要" || firstLine === "**概要";
    if (!hasRemovableHeading && !alreadyInRequestedFormat) {
      plan.push({id:badge.id,name:badge.name,category:badge.category,pageid:page.pageid,status:"skipped_format"});
      continue;
    }
    const updatedSource = hasRemovableHeading ? lines.slice(2).join("\n").replace(/^\n+/,"") : source;
    const currentTags = typeof page.tags === "string" ? page.tags.split(",").map(tag => tag.trim()).filter(Boolean) : [];
    const requiredTags = ["バッジ","カテゴリ-" + badge.category];
    const missingTags = requiredTags.filter(tag => !currentTags.includes(tag));
    plan.push({
      id:badge.id,
      name:badge.name,
      category:badge.category,
      pageid:page.pageid,
      etag:page.etag,
      body:updatedSource,
      body_changed:updatedSource !== source,
      current_tags:currentTags,
      tags_to_add:missingTags,
      status:updatedSource === source ? "body_already_updated" : "ready"
    });
  }
  return {service:service,plan:plan};
}

function previewExistingBadgePageUpdates() {
  const result = getExistingBadgePageUpdatePlan();
  const summary = {
    ok:true,
    write_performed:false,
    target_count:result.plan.length,
    body_update_count:result.plan.filter(item => item.status === "ready").length,
    already_updated_count:result.plan.filter(item => item.status === "body_already_updated").length,
    skipped_count:result.plan.filter(item => item.status !== "ready" && item.status !== "body_already_updated").length,
    tag_additions:result.plan.filter(item => item.tags_to_add && item.tags_to_add.length).map(item => ({
      name:item.name,
      tags:item.tags_to_add
    })),
    results:result.plan.map(item => ({
      id:item.id,
      name:item.name,
      category:item.category,
      pageid:item.pageid || null,
      status:item.status,
      tags_to_add:item.tags_to_add || []
    })),
    note:"このプレビューはページを変更しません。タグは外部連携APIでは更新できないため、タグ追加一覧を手動反映してください。"
  };
  Logger.log(JSON.stringify({
    ok:summary.ok,
    write_performed:summary.write_performed,
    target_count:summary.target_count,
    body_update_count:summary.body_update_count,
    already_updated_count:summary.already_updated_count,
    skipped_count:summary.skipped_count,
    tag_addition_count:summary.tag_additions.length,
    skipped_pages:summary.results.filter(item => item.status !== "ready" && item.status !== "body_already_updated")
  },null,2));
  return summary;
}

function updateExistingBadgePages() {
  const result = getExistingBadgePageUpdatePlan();
  const service = result.service;
  const outcomes = [];
  for (const item of result.plan) {
    if (item.status !== "ready") {
      outcomes.push({
        id:item.id,
        name:item.name,
        pageid:item.pageid || null,
        status:item.status,
        tags_to_add:item.tags_to_add || []
      });
      continue;
    }
    const idempotencyKey = Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        "existing-badge-page:" + item.id + ":" + item.body
      )
    ).replace(/=+$/,"");
    const response = UrlFetchApp.fetch("https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/" + item.pageid,{
      method:"put",
      contentType:"application/json",
      headers:{
        Authorization:"Bearer " + service.getAccessToken(),
        Accept:"application/json",
        "User-Agent":"Badge-Wiki-Sync/1.0",
        "If-Match":item.etag,
        "Idempotency-Key":idempotencyKey
      },
      payload:JSON.stringify({body:item.body}),
      muteHttpExceptions:true
    });
    const status = response.getResponseCode();
    const responseText = response.getContentText();
    if (status !== 200) {
      outcomes.push({
        id:item.id,
        name:item.name,
        pageid:item.pageid,
        status:"update_failed",
        detail:"HTTP " + status + ": " + responseText,
        tags_to_add:item.tags_to_add
      });
      continue;
    }
    const updated = JSON.parse(responseText);
    if (!updated.data || updated.data.pageid !== item.pageid) {
      outcomes.push({
        id:item.id,
        name:item.name,
        pageid:item.pageid,
        status:"update_result_unconfirmed",
        tags_to_add:item.tags_to_add
      });
      continue;
    }
    outcomes.push({
      id:item.id,
      name:item.name,
      pageid:item.pageid,
      status:"updated",
      tags_to_add:item.tags_to_add
    });
  }
  const summary = {
    ok:outcomes.every(item => item.status === "updated" || item.status === "body_already_updated"),
    write_performed:true,
    updated_count:outcomes.filter(item => item.status === "updated").length,
    skipped_count:outcomes.filter(item => item.status !== "updated").length,
    tag_additions:outcomes.filter(item => item.tags_to_add && item.tags_to_add.length).map(item => ({
      name:item.name,
      tags:item.tags_to_add
    })),
    results:outcomes,
    note:"本文のみ更新しました。タグは外部連携APIでは更新できないため、tag_additionsを手動反映してください。"
  };
  Logger.log(JSON.stringify(summary,null,2));
  return summary;
}

function getBadgePageCreationPlan() {
  const config = loadWikiInstructions();
  if (!config.enabled) throw new Error("Wiki自動処理が無効になっています。");
  const selectedBadges = config.badges.filter(badge =>
    badge &&
    typeof badge.id === "string" &&
    typeof badge.name === "string" &&
    typeof badge.condition === "string" &&
    typeof badge.hidden === "boolean" &&
    typeof badge.category === "string"
  );
  if (selectedBadges.length !== 63) throw new Error("アドオンの登録バッジ数と設定数が一致しません。対象数: " + selectedBadges.length);
  const ids = new Set(selectedBadges.map(badge => badge.id));
  const names = new Set(selectedBadges.map(badge => badge.name));
  if (ids.size !== selectedBadges.length || names.size !== selectedBadges.length) {
    throw new Error("バッジのIDまたは名前が重複しています。");
  }
  const service = getAtwikiService();
  if (!service.hasAccess()) throw new Error("atwiki OAuth認証が確認できません。");
  const templateUrl = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/23";
  const templateResponse = UrlFetchApp.fetch(templateUrl,{
    method:"get",
    headers:{
      Authorization:"Bearer " + service.getAccessToken(),
      Accept:"application/json",
      "User-Agent":"Badge-Wiki-Sync/1.0"
    },
    muteHttpExceptions:true
  });
  const templateStatus = templateResponse.getResponseCode();
  const templateText = templateResponse.getContentText();
  if (templateStatus !== 200) throw new Error("テンプレート取得失敗 HTTP " + templateStatus + ": " + templateText);
  const template = JSON.parse(templateText);
  if (template.pageid !== 23 || typeof template.source !== "string" || !template.source.includes("(概要)") || !template.source.includes("(入手条件)")) {
    throw new Error("テンプレートページの内容を確認できません。");
  }
  const pages = getAllAtwikiPages(service);
  const pageMap = new Map(pages.map(page => [page.pagename,page]));
  const plan = [];
  for (const badge of selectedBadges) {
    const existing = pageMap.get(badge.name);
    if (existing) {
      plan.push({id:badge.id,name:badge.name,hidden:badge.hidden,category:badge.category,pageid:existing.pageid,status:"skipped_existing"});
      continue;
    }
    try {
      const relatedBadges = selectedBadges.filter(item => item.category === badge.category);
      const body = buildBadgePageSource(template.source,badge,relatedBadges);
      plan.push({id:badge.id,name:badge.name,hidden:badge.hidden,category:badge.category,body:body,status:"ready"});
    } catch (error) {
      plan.push({id:badge.id,name:badge.name,hidden:badge.hidden,category:badge.category,status:"skipped_invalid",detail:error.message});
    }
  }
  return {service:service,plan:plan};
}

function previewBadgePages() {
  const result = getBadgePageCreationPlan();
  const invalid = result.plan.filter(item => item.status !== "ready" && item.status !== "skipped_existing");
  const summary = {
    ok:invalid.length === 0,
    write_performed:false,
    registered_count:result.plan.length,
    existing_count:result.plan.filter(item => item.status === "skipped_existing").length,
    create_count:result.plan.filter(item => item.status === "ready").length,
    hidden_create_count:result.plan.filter(item => item.status === "ready" && item.hidden).length,
    normal_create_count:result.plan.filter(item => item.status === "ready" && !item.hidden).length,
    skipped_count:invalid.length,
    results:result.plan.map(item => ({id:item.id,name:item.name,hidden:item.hidden,pageid:item.pageid || null,status:item.status,detail:item.detail || null})),
    note:"プレビューのみです。Wikiページの作成・編集・閲覧権限変更は行っていません。"
  };
  Logger.log(JSON.stringify(summary,null,2));
  return summary;
}

function createBadgePages() {
  const result = getBadgePageCreationPlan();
  const invalid = result.plan.filter(item => item.status !== "ready" && item.status !== "skipped_existing");
  if (invalid.length) throw new Error("ページ作成前の検証に失敗しました: " + JSON.stringify(invalid.map(item => ({id:item.id,name:item.name,status:item.status,detail:item.detail}))));
  const outcomes = [];
  for (const item of result.plan) {
    if (item.status === "skipped_existing") {
      outcomes.push({id:item.id,name:item.name,hidden:item.hidden,pageid:item.pageid,status:"skipped_existing"});
      continue;
    }
    const idempotencyKey = Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        "badge-page:" + item.id + ":" + item.body
      )
    ).replace(/=+$/,"");
    const createResponse = UrlFetchApp.fetch("https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages",{
      method:"post",
      contentType:"application/json",
      headers:{
        Authorization:"Bearer " + result.service.getAccessToken(),
        Accept:"application/json",
        "User-Agent":"Badge-Wiki-Sync/1.0",
        "Idempotency-Key":idempotencyKey
      },
      payload:JSON.stringify({pagename:item.name,body:item.body}),
      muteHttpExceptions:true
    });
    const createStatus = createResponse.getResponseCode();
    const createText = createResponse.getContentText();
    if (createStatus === 409) {
      outcomes.push({id:item.id,name:item.name,hidden:item.hidden,status:"skipped_conflict"});
      continue;
    }
    if (createStatus !== 201) {
      outcomes.push({id:item.id,name:item.name,hidden:item.hidden,status:"create_failed",detail:"HTTP " + createStatus + ": " + createText});
      continue;
    }
    const created = JSON.parse(createText);
    if (!created.data || typeof created.data.pageid !== "number" || created.data.pagename !== item.name) {
      outcomes.push({id:item.id,name:item.name,hidden:item.hidden,status:"create_result_unconfirmed"});
      continue;
    }
    outcomes.push({id:item.id,name:item.name,hidden:item.hidden,pageid:created.data.pageid,status:"created"});
  }
  const summary = {
    ok:outcomes.every(item => item.status === "created" || item.status === "skipped_existing" || item.status === "skipped_conflict"),
    write_performed:true,
    registered_count:result.plan.length,
    created_count:outcomes.filter(item => item.status === "created").length,
    hidden_created_count:outcomes.filter(item => item.status === "created" && item.hidden).length,
    normal_created_count:outcomes.filter(item => item.status === "created" && !item.hidden).length,
    skipped_count:outcomes.filter(item => item.status !== "created").length,
    results:outcomes,
    permission_note:"隠しバッジの閲覧権限はこのAPIでは変更できません。作成後に@wiki管理画面からメンバー限定へ変更してください。"
  };
  Logger.log(JSON.stringify(summary,null,2));
  return summary;
}



function removeNotesSectionFromSource(source) {
  const normalized = String(source).replace(/\r\n/g,"\n");
  const lines = normalized.split("\n");
  const headingPattern = /^(?:\*{1,6}|#{1,6})\s*備考\s*$/;
  const anyHeadingPattern = /^(?:\*{1,6}|#{1,6})\s*.+$/;
  const start = lines.findIndex(line => headingPattern.test(line.trim()));
  if (start === -1) return {source:normalized,changed:false,found:false};
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (anyHeadingPattern.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0,start);
  const after = lines.slice(end);
  while (before.length && before[before.length - 1].trim() === "") before.pop();
  while (after.length && after[0].trim() === "") after.shift();
  const result = before.concat(after);
  return {source:result.join("\n").replace(/\n{3,}/g,"\n\n"),changed:true,found:true};
}

function getBadgeNotesRemovalPlan() {
  const config = loadWikiInstructions();
  if (!config.enabled) throw new Error("Wiki自動処理が無効になっています。");
  const badges = config.badges.filter(badge =>
    badge &&
    typeof badge.id === "string" &&
    typeof badge.name === "string" &&
    typeof badge.category === "string" &&
    badge.hidden === false &&
    badge.category !== "play"
  );
  if (badges.length !== 31) throw new Error("対象バッジ数が想定と異なります。対象数: " + badges.length);
  const service = getAtwikiService();
  if (!service.hasAccess()) throw new Error("atwiki OAuth認証が確認できません。");
  const pages = getAllAtwikiPages(service);
  const pageMap = new Map(pages.map(page => [page.pagename,page]));
  const targets = [{name:"バッジ解説テンプレート",pageid:23,type:"template"}];
  for (const badge of badges) {
    const listedPage = pageMap.get(badge.name);
    if (!listedPage || typeof listedPage.pageid !== "number") {
      targets.push({id:badge.id,name:badge.name,category:badge.category,status:"page_not_found"});
      continue;
    }
    targets.push({id:badge.id,name:badge.name,category:badge.category,pageid:listedPage.pageid,type:"badge"});
  }
  const plan = [];
  for (const target of targets) {
    if (target.status) {
      plan.push(target);
      continue;
    }
    const url = "https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/" + target.pageid;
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
    if (status !== 200) {
      plan.push({id:target.id || null,name:target.name,pageid:target.pageid,status:"read_failed",detail:"HTTP " + status + ": " + responseText});
      continue;
    }
    const page = JSON.parse(responseText);
    if (page.pageid !== target.pageid || typeof page.source !== "string" || !page.etag) {
      plan.push({id:target.id || null,name:target.name,pageid:target.pageid,status:"invalid_page_data"});
      continue;
    }
    const removal = removeNotesSectionFromSource(page.source);
    plan.push({
      id:target.id || null,
      name:target.name,
      category:target.category || null,
      type:target.type,
      pageid:page.pageid,
      etag:page.etag,
      body:removal.source,
      status:removal.changed ? "ready" : "no_notes_section"
    });
  }
  return {service:service,plan:plan};
}

function previewRemoveBadgeNotes() {
  const result = getBadgeNotesRemovalPlan();
  const summary = {
    ok:result.plan.every(item => item.status === "ready" || item.status === "no_notes_section"),
    write_performed:false,
    target_count:result.plan.length,
    ready_count:result.plan.filter(item => item.status === "ready").length,
    already_clean_count:result.plan.filter(item => item.status === "no_notes_section").length,
    skipped_count:result.plan.filter(item => item.status !== "ready" && item.status !== "no_notes_section").length,
    results:result.plan.map(item => ({
      name:item.name,
      pageid:item.pageid || null,
      type:item.type || null,
      status:item.status
    })),
    note:"プレビューのみです。既存のバッジ31ページとテンプレートページ23を確認し、Wikiの編集は行っていません。"
  };
  Logger.log(JSON.stringify(summary,null,2));
  return summary;
}

function removeBadgeNotes() {
  const result = getBadgeNotesRemovalPlan();
  const invalid = result.plan.filter(item => item.status !== "ready" && item.status !== "no_notes_section");
  if (invalid.length) {
    throw new Error("未確認の対象ページがあるため更新を中止しました: " + JSON.stringify(invalid.map(item => ({name:item.name,pageid:item.pageid || null,status:item.status}))));
  }
  const outcomes = [];
  for (const item of result.plan) {
    if (item.status === "no_notes_section") {
      outcomes.push({name:item.name,pageid:item.pageid,status:"already_clean"});
      continue;
    }
    const idempotencyKey = Utilities.base64EncodeWebSafe(
      Utilities.computeDigest(
        Utilities.DigestAlgorithm.SHA_256,
        "remove-badge-notes:" + item.pageid + ":" + item.body
      )
    ).replace(/=+$/,"");
    const response = UrlFetchApp.fetch("https://w.atwiki.jp/_api/v1/wikis/badge-addon/pages/" + item.pageid,{
      method:"put",
      contentType:"application/json",
      headers:{
        Authorization:"Bearer " + result.service.getAccessToken(),
        Accept:"application/json",
        "User-Agent":"Badge-Wiki-Sync/1.0",
        "If-Match":item.etag,
        "Idempotency-Key":idempotencyKey
      },
      payload:JSON.stringify({body:item.body}),
      muteHttpExceptions:true
    });
    const status = response.getResponseCode();
    const responseText = response.getContentText();
    if (status !== 200) {
      outcomes.push({name:item.name,pageid:item.pageid,status:"update_failed",detail:"HTTP " + status + ": " + responseText});
      continue;
    }
    const updatedPage = JSON.parse(responseText);
    outcomes.push({
      name:item.name,
      pageid:item.pageid,
      status:updatedPage.data && updatedPage.data.pageid === item.pageid ? "updated" : "update_result_unconfirmed"
    });
  }
  const summary = {
    ok:outcomes.every(item => item.status === "updated" || item.status === "already_clean"),
    write_performed:true,
    updated_count:outcomes.filter(item => item.status === "updated").length,
    already_clean_count:outcomes.filter(item => item.status === "already_clean").length,
    failed_count:outcomes.filter(item => item.status !== "updated" && item.status !== "already_clean").length,
    results:outcomes
  };
  Logger.log(JSON.stringify(summary,null,2));
  return summary;
}
