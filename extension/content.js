// Bangermeter — content script: timeline badges, breakdown panel, compose meter
// Runs on x.com / twitter.com. Depends on weights.js + scoring.js (same isolated world).

(function () {
  "use strict";

  var settings = Object.assign({}, BANGERMETER_DEFAULT_SETTINGS);
  var scanTimer = null;
  var I18N = BANGERMETER_I18N;
  // t() takes one string literal, so store-assets/i18n-coverage.js can read
  // every key. tl() is the same lookup for data: labels and panel text that
  // live in weights.js or scoring.js, which the coverage script reads from the
  // config instead.
  var t = I18N.t;
  var tl = I18N.t;
  var lastXLanguage = null;

  // Auto follows X's own display language (<html lang>); the popup can pin
  // English or Japanese. X's language is recorded for the popup and welcome
  // page, which are not on x.com and cannot read it themselves.
  function applyLanguage() {
    var htmlLang = document.documentElement.getAttribute("lang");
    I18N.setLanguage(I18N.resolveLanguage(settings.uiLanguage, htmlLang, navigator.language));
    var xLanguage = I18N.resolveLanguage("auto", htmlLang, navigator.language);
    if (xLanguage === lastXLanguage) return;
    lastXLanguage = xLanguage;
    try { chrome.storage.local.set({ lastXLanguage: xLanguage }); } catch (e) { /* userscript */ }
  }
  applyLanguage();

  try {
    chrome.storage.sync.get(BANGERMETER_DEFAULT_SETTINGS, function (stored) {
      settings = Object.assign({}, BANGERMETER_DEFAULT_SETTINGS, stored || {});
      applyLanguage();
      if (!settings.showBadges) removeAllBadges();
      fullRescan();
    });
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "sync") return;
      Object.keys(changes).forEach(function (k) { settings[k] = changes[k].newValue; });
      applyLanguage();
      // An open panel was drawn in the old language; badges redraw on the rescan.
      if (changes.uiLanguage) closePanel();
      if (!settings.showBadges) removeAllBadges();
      fullRescan();
    });
  } catch (e) { /* storage unavailable — run with defaults */ }

  // ── theming ───────────────────────────────────────────────────────────────
  // Panel + meter follow X's OWN theme (default/dim/lights-out), not the OS,
  // unless the user pins light/dark in settings. The badge stays light — brand.
  function xThemeIsDark() {
    try {
      var bg = getComputedStyle(document.body).backgroundColor;
      var m = bg.match(/\d+/g);
      if (!m || m.length < 3) return false;
      var lum = 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2];
      return lum < 128;
    } catch (e) { return false; }
  }

  function applyTheme(node) {
    var mode = settings.theme || "auto";
    var dark = mode === "dark" || (mode === "auto" && xThemeIsDark());
    if (dark) node.setAttribute("data-bm-theme", "dark");
    else node.removeAttribute("data-bm-theme");
  }

  // ── tweet feature extraction ──────────────────────────────────────────────

  // Locale-independent single-count extraction: the first numeric token in a
  // label. Used only on elements whose data-testid already names the count
  // (reply/retweet/like buttons), so the word around the number never matters.
  function firstCountIn(label) {
    if (!label) return null;
    var m = label.match(/[\d.,]+\s?[KMB]?/);
    return m ? BangermeterEngine.parseCount(m[0]) : null;
  }

  function extractCounts(article) {
    var counts = {};
    var group = article.querySelector('div[role="group"][aria-label]');
    // Word-table parse (engine, locale-aware) — one query covers all five counts.
    if (group) counts = BangermeterEngine.parseActionBarLabel(group.getAttribute("aria-label"));

    // Per-button fallback when the group label was empty OR in a locale the
    // word table does not know: data-testid is the same in every locale, so
    // pairing it with the first numeric token needs no translation.
    [["reply", "replies"], ["retweet", "retweets"], ["like", "likes"],
     ["bookmark", "bookmarks"]].forEach(function (pair) {
      if (counts[pair[1]] != null) return;
      var btn = article.querySelector('button[data-testid="' + pair[0] + '"]');
      if (btn) {
        var parsed = firstCountIn(btn.getAttribute("aria-label"));
        if (parsed != null) counts[pair[1]] = parsed;
      }
    });
    if (counts.views == null) {
      var analytics = article.querySelector('a[href*="/analytics"]');
      if (analytics) {
        var parsed = firstCountIn(analytics.getAttribute("aria-label"));
        if (parsed != null) counts.views = parsed;
      }
    }
    ["replies", "retweets", "likes", "bookmarks"].forEach(function (k) {
      if (counts[k] == null) counts[k] = 0;
    });
    return counts;
  }

  // The author's handle, from the first profile link in the header that is not
  // inside a quoted-tweet card. Used only for the in-slate diversity count and
  // the panel line that reports it — never persisted.
  function authorHandleOf(article) {
    var links = article.querySelectorAll('[data-testid="User-Name"] a[href^="/"]');
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      var qc = link.closest('div[role="link"]');
      if (qc && qc.querySelector('[data-testid="tweetText"]')) continue;
      var m = (link.getAttribute("href") || "").match(/^\/([A-Za-z0-9_]{1,20})(?:[/?#]|$)/);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }

  // Link previews, polls and Community Notes: their wording is chosen by
  // someone else, and X draws the "Visibility limited" header outside them.
  var NOT_X_WORDING = '[data-testid="card.wrapper"], [data-testid="cardPoll"], [data-testid="birdwatch-pivot"]';

  // The text BangermeterEngine.visibilityLimitedVerdict reads. X draws the
  // header after the post's text and media, and draws a quoted post's
  // header inside the quote card.
  function visibilityLimitedText(article) {
    // A quote card is a div[role="link"] holding the quoted post's text, or
    // only its name block when that post has none (a photo, say). Cards are
    // collected up front because X wraps the quoted header in a link of its
    // own, where closest('div[role="link"]') would stop short of the card.
    var cards = [].filter.call(article.querySelectorAll('div[role="link"]'), function (l) {
      return !!l.querySelector('[data-testid="tweetText"], [data-testid="User-Name"]');
    });
    function inCard(node) {
      for (var i = 0; i < cards.length; i++) if (cards[i].contains(node)) return true;
      return false;
    }
    function firstOutsideCards(selector) {
      var nodes = article.querySelectorAll(selector);
      for (var i = 0; i < nodes.length; i++) if (!inCard(nodes[i])) return nodes[i];
      return null;
    }
    // The header follows this post's own text, or its name block if it has
    // no text. In that case the article's first tweetText is the quoted post's.
    var ownText = firstOutsideCards('[data-testid="tweetText"]');
    var anchor = ownText || firstOutsideCards('[data-testid="User-Name"]');
    // Cut from the 200-character window: the cards, then the outermost of
    // the other regions whose words are not X's, outside the cards.
    var cut = cards.slice();
    [].forEach.call(article.querySelectorAll(NOT_X_WORDING +
        ', [data-testid="User-Name"], [data-testid="socialContext"]'), function (r) {
      if (inCard(r) || (r.parentElement && r.parentElement.closest(NOT_X_WORDING))) return;
      cut.push(r);
    });
    return {
      articleText: article.innerText,
      postText: ownText ? ownText.innerText : "",
      cutTexts: cut.map(function (r) { return r.innerText; }),
      belowText: anchor ? textAfter(article, anchor, inCard) : "",
      quotedText: cards.map(function (c) {
        var start = c.querySelector('[data-testid="tweetText"]') ||
          c.querySelector('[data-testid="User-Name"]');
        return textAfter(c, start, function () { return false; });
      }).join("\n")
    };
  }

  // Text nodes after `anchor` inside `root`, one per line, minus any node
  // `skip` rejects and anything in a link preview, poll or Community Note.
  function textAfter(root, anchor, skip) {
    var out = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (var n = walker.nextNode(); n; n = walker.nextNode()) {
      if (anchor.contains(n) ||
          !(anchor.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
      if (skip(n)) continue;
      if (n.parentElement && n.parentElement.closest(NOT_X_WORDING)) continue;
      out.push(n.nodeValue);
    }
    return out.join("\n");
  }

  // How many posts by the same author sit ABOVE this one among the currently
  // rendered articles — the k in production's diversity_multiplier. The
  // virtualized list only keeps a window of posts mounted, so this is a lower
  // bound on the true slate rank, not an exact figure.
  function authorSlateRank(article, handle) {
    if (!handle) return 0;
    var all = document.querySelectorAll('article[data-testid="tweet"]');
    var k = 0;
    for (var i = 0; i < all.length; i++) {
      if (all[i] === article) break;
      if (authorHandleOf(all[i]) === handle) k++;
    }
    return k;
  }

  // Structural context the reply verdict needs on conversation and
  // /with_replies surfaces, where X renders no "Replying to" label and the
  // parent post's position IS the marker. Deliberately not computed on a
  // timeline: adjacency is meaningless there (every neighbor is a different
  // author) and walking the column per article would cost for nothing.
  function threadContext(article, surface) {
    if (surface === "timeline") return {};
    var col = document.querySelector('[data-testid="primaryColumn"]') || document;
    var articles = [].slice.call(col.querySelectorAll('article[data-testid="tweet"]'));
    var idx = articles.indexOf(article);
    if (idx < 0) return {};
    var ctx = { hasArticleAbove: idx > 0, hasPrevArticle: idx > 0 };
    if (idx > 0) {
      var prev = authorHandleOf(articles[idx - 1]);
      var mine = authorHandleOf(article);
      ctx.prevAuthorDiffers = !!(prev && mine && prev !== mine);
    }
    if (surface === "conversation") {
      // Below the thread X shows recommendations under a "Discover more"
      // heading; those are not replies to anything. Match the HEADING ELEMENT,
      // never its text — the element is the same in every locale, the words
      // are not.
      var heading = col.querySelector(
        '[data-testid="cellInnerDiv"] [role="heading"][aria-level="2"], [data-testid="cellInnerDiv"] h2');
      if (heading) {
        ctx.beyondThread = !!(heading.compareDocumentPosition(article) &
          Node.DOCUMENT_POSITION_FOLLOWING);
      }
    }
    return ctx;
  }

  function extractFeatures(article) {
    var textEl = article.querySelector('[data-testid="tweetText"]');
    var text = textEl ? textEl.innerText : "";

    // A quote-tweet embed is a div[role="link"] card containing its own tweetText.
    // Media inside it belongs to the QUOTED tweet, not the one being scored.
    function inQuote(node) {
      var link = node.closest('div[role="link"]');
      return !!(link && link.querySelector('[data-testid="tweetText"]'));
    }
    function anyOutsideQuote(selector) {
      var nodes = article.querySelectorAll(selector);
      for (var i = 0; i < nodes.length; i++) {
        if (!inQuote(nodes[i])) return true;
      }
      return false;
    }

    var hasVideo = anyOutsideQuote('[data-testid="videoPlayer"], [data-testid="videoComponent"], video');
    var hasImage = anyOutsideQuote('[data-testid="tweetPhoto"]');

    // The video-quality-view head is gated on duration > 10s (candidates_util.rs).
    // GIFs never qualify, and X labels them explicitly. Where a duration overlay
    // is present ("0:23" / "1:04:12") we can settle it outright; otherwise the
    // duration is unknown and we say so rather than assuming it qualifies.
    var isGif = hasVideo && /(^|\s)GIF(\s|$)/.test(article.innerText.slice(0, 400));
    var videoSeconds = null;
    if (hasVideo && !isGif) {
      var durMatch = article.innerText.match(/(?:^|\s)(\d{1,2}:\d{2}(?::\d{2})?)(?:\s|$)/);
      if (durMatch) {
        var parts = durMatch[1].split(":").map(Number);
        videoSeconds = parts.length === 3
          ? parts[0] * 3600 + parts[1] * 60 + parts[2]
          : parts[0] * 60 + parts[1];
      }
    }
    var hasCard = anyOutsideQuote('[data-testid="card.wrapper"]');
    var hasTco = !!(textEl && textEl.querySelector('a[href*="//t.co/"]'));
    var linkishAnchor = false;
    if (textEl) {
      var anchors = textEl.querySelectorAll("a");
      for (var i = 0; i < anchors.length; i++) {
        var anchorText = (anchors[i].textContent || "").trim();
        if (!/^[@#$]/.test(anchorText) && /\w+\.[a-z]{2,}/i.test(anchorText)) { linkishAnchor = true; break; }
      }
    }
    var hashtagCount = textEl ? textEl.querySelectorAll('a[href*="/hashtag/"]').length : 0;

    // The repost line ("Alice reposted", "山田さんがリポスト", "Repost di
    // Marco"). Locale table lives in the engine.
    var socialContext = article.querySelector('[data-testid="socialContext"]');
    var isRepost = !!(socialContext && BangermeterEngine.repostMarkerIn(socialContext.innerText));

    // Signal 1 — the "Replying to" label. It renders ABOVE the tweet's own
    // text, so scan only the header region; that keeps the contains-mode
    // locales (tr/hi/ko, where the phrase trails the mentions) from matching
    // a phrase inside the post body. Locale table lives in the engine.
    var hasMarker = false;
    if (!isRepost) {
      var headerText = article.innerText;
      if (text) {
        var textStart = headerText.indexOf(text.slice(0, 40));
        if (textStart > 0) headerText = headerText.slice(0, textStart);
      }
      // The author's display name renders in this same region and is chosen
      // by the author — a name that reads like a reply marker must not flip
      // the flag, so lines belonging to the User-Name block are skipped.
      var nameLines = {};
      var nameEl = article.querySelector('[data-testid="User-Name"]');
      if (nameEl) {
        nameEl.innerText.split("\n").forEach(function (l) { nameLines[l.trim()] = true; });
      }
      var markerLines = headerText.slice(0, 300).split("\n");
      for (var ml = 0; ml < markerLines.length; ml++) {
        if (nameLines[markerLines[ml].trim()]) continue;
        if (BangermeterEngine.replyMarkerIn(markerLines[ml])) { hasMarker = true; break; }
      }
    }

    // Signal 2 — position. X renders NO label inside a conversation or on
    // /with_replies; there the parent post above IS the marker.
    var surface = BangermeterEngine.surfaceFromPath(location.pathname);
    var tctx = threadContext(article, surface);
    var verdict = BangermeterEngine.replyVerdict({
      surface: surface,
      isRepost: isRepost,
      hasMarker: hasMarker,
      hasArticleAbove: tctx.hasArticleAbove,
      hasPrevArticle: tctx.hasPrevArticle,
      prevAuthorDiffers: tctx.prevAuthorDiffers,
      beyondThread: tctx.beyondThread
    });
    var isReply = verdict.isReply;

    // Does THIS post quote another? (enables the quoted-click head)
    var quoteCard = article.querySelector('div[role="link"]');
    var isQuote = !!(quoteCard && quoteCard.querySelector('[data-testid="tweetText"]'));

    var ageMinutes = null;
    var timeEl = article.querySelector("time[datetime]");
    if (timeEl) {
      var ts = Date.parse(timeEl.getAttribute("datetime"));
      if (!isNaN(ts)) ageMinutes = Math.max(0, (Date.now() - ts) / 60000);
    }

    var isThreadStarter = /🧵/.test(text) || /(^|\s)1\/\d+/.test(text);

    // Verified badge on the AUTHOR (not a quoted tweet's author)
    var isVerified = false;
    var vIcons = article.querySelectorAll('svg[data-testid="icon-verified"]');
    for (var v = 0; v < vIcons.length; v++) {
      if (!inQuote(vIcons[v])) { isVerified = true; break; }
    }

    // Community Note attached (Birdwatch pivot element)
    var hasCommunityNote = !!article.querySelector('[data-testid="birdwatch-pivot"]');

    // X's "Visibility limited" notice (FOSNR labels). For You drops these
    // posts rather than down-ranking them — see sourcedFacts.visibilityLimited.
    // A header inside a quote card is the quoted post's, reported separately.
    var vlVerdict = BangermeterEngine.visibilityLimitedVerdict(visibilityLimitedText(article));
    var visibilityLimited = vlVerdict.own;
    var quotedVisibilityLimited = vlVerdict.quoted;

    var idLink = article.querySelector('a[href*="/status/"] time');
    var tweetId = null;
    if (idLink) {
      var href = idLink.parentElement.getAttribute("href") || "";
      var idm = href.match(/status\/(\d+)/);
      if (idm) tweetId = idm[1];
    }

    return {
      tweetId: tweetId,
      authorHandle: authorHandleOf(article),
      text: text,
      counts: extractCounts(article),
      hasVideo: hasVideo,
      isGif: isGif,
      videoSeconds: videoSeconds,
      hasImage: hasImage,
      hasExternalLink: hasCard || hasTco || linkishAnchor,
      hashtagCount: hashtagCount,
      isReply: isReply,
      replySignal: verdict.signal,
      isRepost: isRepost,
      isQuote: isQuote,
      isThreadStarter: isThreadStarter,
      isVerified: isVerified,
      hasCommunityNote: hasCommunityNote,
      visibilityLimited: visibilityLimited,
      quotedVisibilityLimited: quotedVisibilityLimited,
      ageMinutes: ageMinutes
    };
  }

  // ── badge injection ───────────────────────────────────────────────────────

  function scoreLevel(s) { return s >= 65 ? "high" : s >= 40 ? "mid" : "low"; }

  function renderBadge(article) {
    // Same selector extractCounts uses, so badge home and count source agree;
    // unqualified fallback in case the action bar ever loses its aria-label.
    var group = article.querySelector('div[role="group"][aria-label]') ||
      article.querySelector('div[role="group"]');
    if (!group) return;

    var features = extractFeatures(article);
    var result = BangermeterEngine.scoreTweet(features, settings);

    var badge = article.querySelector(".bangermeter-badge");
    if (!badge) {
      badge = document.createElement("div");
      badge.className = "bangermeter-badge";
      badge.setAttribute("role", "button");
      badge.setAttribute("tabindex", "0");
      badge.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        togglePanel(article, badge);
      }, true);
      // role="button" divs don't fire click on Enter/Space by themselves
      badge.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          togglePanel(article, badge);
        }
      }, true);
      group.appendChild(badge);
    }

    // Set on every pass, not only at creation, so a language switch reaches
    // badges that already exist.
    badge.title = t("Bangermeter — click for breakdown, click again to close");
    badge.setAttribute("lang", I18N.getLanguage());
    badge.textContent = "";
    badge.appendChild(boltBox());

    var c = document.createElement("span");
    c.className = "bangermeter-seg bangermeter-" + scoreLevel(result.content.score);
    c.textContent = "C" + result.content.score;
    c.title = t("Content score (prospective)");
    badge.appendChild(c);

    if (result.engagement.available) {
      var e = document.createElement("span");
      e.className = "bangermeter-seg bangermeter-" + scoreLevel(result.engagement.score);
      e.textContent = "E" + (result.engagement.lowSample ? "~" : "") + result.engagement.score;
      e.title = result.engagement.lowSample
        ? t("Engagement score — low view sample, smoothed toward median")
        : t("Engagement score (how the weights value actual engagement)");
      badge.appendChild(e);
    }

    article.setAttribute("data-bangermeter", features.tweetId || "scored");
  }

  function removeAllBadges() {
    document.querySelectorAll(".bangermeter-badge").forEach(function (b) { b.remove(); });
    document.querySelectorAll("[data-bangermeter]").forEach(function (a) {
      a.removeAttribute("data-bangermeter");
    });
  }

  // ── breakdown panel ───────────────────────────────────────────────────────

  var panel = null;
  var lastBadgeFocus = null;

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  // Inline SVG icons (static strings only — never interpolate page content here)
  var SVG_ICONS = {
    bolt: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z"/></svg>',
    reply: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 4h18v13h-9l-6 4v-4H3V4z"/></svg>',
    repost: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 3 4 7h3v7h2V7h3L8 3zm8 18 4-4h-3v-7h-2v7h-3l4 4z"/></svg>',
    like: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 21C5.5 15.5 2 12 2 8a5 5 0 0 1 10-1 5 5 0 0 1 10 1c0 4-3.5 7.5-10 13z"/></svg>',
    bookmark: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3h12v18l-6-5-6 5V3z"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 3"/></svg>'
  };

  function icon(name) {
    var span = el("span", "bangermeter-icon");
    span.innerHTML = SVG_ICONS[name] || "";
    return span;
  }

  // Yellow square with black bolt — the brand mark
  function boltBox() {
    var box = el("span", "bangermeter-bolt-box");
    box.innerHTML = SVG_ICONS.bolt;
    return box;
  }

  function fmtP(p) {
    if (p >= 0.01) return (p * 100).toFixed(1) + "%";
    return (p * 100).toPrecision(2) + "%";
  }

  // Plain-English one-liners per detected signal (math lives in the tooltip +
  // details). Figures come from the weight table: the video line said 0.05 for
  // two months after X zeroed vqv on Aug 25, 2026, because it was typed in.
  function plainSignal(id) {
    var H = BANGERMETER_CONFIG.heads;
    switch (id) {
      case "question": return t("Asks a question — invites replies, the algorithm's favorite signal");
      case "conversation_length": return t("Meaty text — gives people a conversation to click into");
      case "thread_starter": return t("Starts a thread — keeps readers on the post longer");
      case "media_image": return t("Has a picture — small boost to likes");
      case "has_video":
        return H.vqv.weight === 0
          ? t("Has video — opening it pays {videoOpen}; a full watch earns nothing extra (vqv is 0)",
            { videoOpen: H.video_open.weight })
          : t("Has video — opening it pays {videoOpen}; a watch over {seconds} seconds pays {vqv}",
            { videoOpen: H.video_open.weight, vqv: H.vqv.weight,
              seconds: BANGERMETER_CONFIG.sourcedFacts.minVideoDurationMs.value / 1000 });
      case "external_link":
        return t("Contains a link — opening it pays {openLink}, small but not zero", { openLink: H.open_link.weight });
      case "link_no_context": return t("Mostly just a link — low-context link posts do worse");
      case "many_hashtags": return t("3+ hashtags — the old algorithm flags hashtag piles");
      case "engagement_bait": return t("“Like if…” bait — invites “show less” clicks and penalties");
      case "all_caps_shout": return t("MOSTLY CAPS — reads as shouting, invites negative feedback");
    }
    return null;
  }

  // r.reason and r.label are compared in English: scoring.js writes them, and
  // only what is returned here is translated.
  function plainRescorerText(r) {
    if (r.reason === "Out-of-network view assumed") return t("Out-of-network view assumed — scored at 75%");
    if (r.reason === "In-network reply") return t("This is a reply — replies take the same 75% discount as out-of-network posts");
    if (r.reason === "In-network repost") return t("This is a repost — reposts take the same 75% discount as out-of-network posts");
    if (r.label.indexOf("Verified") === 0) {
      return t("Verified author — ×{factor} boost per 2023 code (absent from the 2026 release)", { factor: r.factor });
    }
    if (r.label.indexOf("Community-noted") === 0) {
      return t("Community Note attached — future engagement suppressed ~50% (three causal studies)");
    }
    return rescorerLabel(r);
  }

  // The verified rescorer's label carries its factor, so it has a template;
  // the others are fixed labels from weights.js.
  function rescorerLabel(r) {
    if (r.label.indexOf("Verified author ×") === 0) {
      return t("Verified author ×{factor} (2023 code, absent from the 2026 release)", { factor: r.factor });
    }
    return tl(r.label);
  }

  // Reply weight is viewer-dependent: 5.0 normally, 20.0 on an original post from
  // an author the viewer mutually follows (BidirectionalFollowReplyWeightBoost).
  function likesEquiv(weight) {
    var n = weight / BANGERMETER_CONFIG.heads.favorite.weight;
    var rounded = Math.round(n * 100) / 100;
    return Math.abs(rounded - Math.round(rounded)) < 1e-9 ? String(Math.round(rounded)) : rounded.toFixed(2);
  }

  function replyWorthText() {
    var w = BangermeterEngine.replyWeightFor({
      isMutualFollow: settings.assumeMutualFollow === true,
      isReply: false, isRepost: false
    });
    var likes = likesEquiv(w);
    return settings.assumeMutualFollow
      ? t("each worth {likes} likes (mutual-follow boost on)", { likes: likes })
      : t("each worth {likes} likes", { likes: likes });
  }

  function mathDetails(summaryText) {
    var d = el("details", "bangermeter-math");
    d.appendChild(el("summary", null, summaryText || t("Show the math")));
    return d;
  }

  function subtitle(parent, text) {
    parent.appendChild(el("div", "bangermeter-sub", text));
  }

  function sectionScoreRow(parent, label, score, rawNote) {
    var row = el("div", "bangermeter-panel-scorerow");
    row.appendChild(el("span", "bangermeter-panel-scorelabel", label));
    var v = el("span", "bangermeter-panel-scoreval bangermeter-" + scoreLevel(score), String(score));
    row.appendChild(v);
    if (rawNote) row.appendChild(el("span", "bangermeter-panel-raw", rawNote));
    parent.appendChild(row);
  }

  function contributionList(parent, contributions) {
    var maxAbs = 0;
    contributions.forEach(function (c) { maxAbs = Math.max(maxAbs, Math.abs(c.contribution)); });
    contributions.forEach(function (c) {
      var head = BANGERMETER_CONFIG.heads[c.head];
      var row = el("div", "bangermeter-contrib");
      var bar = el("div", "bangermeter-contrib-bar" + (c.contribution < 0 ? " bangermeter-neg" : ""));
      bar.style.width = maxAbs > 0 ? Math.round(Math.abs(c.contribution) / maxAbs * 100) + "%" : "0";
      row.appendChild(bar);
      // A continuous head multiplies predicted SECONDS, not a probability —
      // formatting 3.0s of dwell as "P 300.0%" read as an impossible chance.
      var name = head ? tl(head.label) : c.head;
      var lbl = el("div", "bangermeter-contrib-label", head && head.continuous
        ? t("{label}  ·  w {w} × {p} s predicted", { label: name, w: c.weight, p: c.p.toFixed(1) })
        : t("{label}  ·  w {w} × P {p}", { label: name, w: c.weight, p: fmtP(c.p) }));
      row.appendChild(lbl);
      var val = el("div", "bangermeter-contrib-val", c.contribution.toFixed(4));
      row.appendChild(val);
      parent.appendChild(row);
    });
  }

  // Score history — a capped, local-only log of panel opens so a creator can
  // see which formats score consistently higher over time. chrome.storage.local
  // (never sync), 200 entries, and only what the popup renders: id, time,
  // scores, reply flag, an 80-char snippet. No author handle, no full text.
  // Writes are serialized through a promise chain: get-then-set is not
  // atomic, and two panel opens racing in the same tick would let the second
  // set() overwrite the first entry.
  var historyWrite = Promise.resolve();
  function recordHistory(features, result) {
    if (!settings.keepHistory) return;
    var entry;
    try {
      entry = BangermeterEngine.makeHistoryEntry(features, result, Date.now());
    } catch (e) { return; }
    historyWrite = historyWrite.then(function () {
      return new Promise(function (resolve) {
        try {
          chrome.storage.local.get({ bmHistory: [] }, function (data) {
            try {
              chrome.storage.local.set({
                bmHistory: BangermeterEngine.pushHistory(data.bmHistory || [], entry, 200)
              }, resolve);
            } catch (e2) { resolve(); }
          });
        } catch (e2) { resolve(); /* storage unavailable (fixture harness) */ }
      });
    });
  }

  // The badge that opened the panel closes it again. Two things made this less
  // obvious than it looks. outsideClose is bound to document in the CAPTURE
  // phase, so it runs BEFORE the badge's own handler — left alone it tore the
  // panel down and the badge immediately rebuilt it, which reads as the button
  // doing nothing at all. And the toggle has to be per-badge: clicking a
  // DIFFERENT post's badge should switch the panel to that post, not dismiss it.
  function togglePanel(article, anchor) {
    if (panel && lastBadgeFocus === anchor) {
      closePanel();
      return;
    }
    openPanel(article, anchor);
  }

  function openPanel(article, anchor) {
    closePanel();
    var features = extractFeatures(article);
    var result = BangermeterEngine.scoreTweet(features, settings);
    recordHistory(features, result);

    panel = el("div", "bangermeter-panel");
    panel.setAttribute("lang", I18N.getLanguage());
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t("Bangermeter score breakdown"));
    applyTheme(panel);
    lastBadgeFocus = anchor;
    var head = el("div", "bangermeter-panel-head");
    var title = el("span", "bangermeter-panel-title");
    title.appendChild(boltBox());
    title.appendChild(document.createTextNode("Bangermeter"));
    head.appendChild(title);
    var close = el("button", "bangermeter-panel-close");
    close.setAttribute("aria-label", t("Close breakdown"));
    // SVG × so it is optically centered (a text glyph sits on its baseline)
    close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="square" aria-hidden="true"><path d="M5.5 5.5 18.5 18.5M18.5 5.5 5.5 18.5"/></svg>';
    close.addEventListener("click", closePanel);
    head.appendChild(close);
    panel.appendChild(head);

    // ── Content appeal (plain English; math collapsed) ──
    var sec1 = el("div", "bangermeter-panel-section");
    sectionScoreRow(sec1, t("Content appeal"), result.content.score, null);
    subtitle(sec1, t("What the algorithm would predict from the content alone. 50 = a typical post."));

    if (result.content.modifiers.length) {
      result.content.modifiers.forEach(function (m) {
        var bad = (m.factor != null && m.factor < 1) ||
          m.id === "engagement_bait" || m.id === "all_caps_shout";
        var neutral = m.id === "has_video";
        var dir = neutral ? "·" : (bad ? "▼" : "▲");
        var cls = neutral ? "" : (bad ? " bangermeter-down" : " bangermeter-up");
        var mrow = el("div", "bangermeter-mod");
        mrow.appendChild(el("span", "bangermeter-mod-dir" + cls, dir));
        mrow.appendChild(el("span", "bangermeter-mod-label", plainSignal(m.id) || tl(m.label)));
        mrow.title = m.why + (m.factor != null ? " (×" + m.factor + ", " + m.provenance + ")" : "");
        sec1.appendChild(mrow);
      });
    } else {
      sec1.appendChild(el("div", "bangermeter-sub", t("No special signals — scored as a typical post.")));
    }
    result.content.rescorers.forEach(function (r) {
      var rrow = el("div", "bangermeter-rescorer",
        (r.factor >= 1 ? "▲ " : "▼ ") + plainRescorerText(r));
      rrow.title = rescorerLabel(r);
      sec1.appendChild(rrow);
    });
    if (result.features.visibilityLimited) {
      var VL = BANGERMETER_CONFIG.sourcedFacts.visibilityLimited;
      var vl = el("div", "bangermeter-rescorer", "▼ " + tl(VL.panel));
      vl.title = VL.note + " (xai-org/x-algorithm at " + VL.verifiedAt + ", " +
        VL.verifiedAsOf + ": " + VL.sources.map(function (s) {
          return s.split(" (")[0];
        }).join(", ") + ")";
      sec1.appendChild(vl);
      sec1.appendChild(el("div", "bangermeter-fineprint", tl(VL.panelDetail)));
    }
    if (result.features.quotedVisibilityLimited) {
      var QVL = BANGERMETER_CONFIG.sourcedFacts.quotedVisibilityLimited;
      var qvl = el("div", "bangermeter-rescorer", "▼ " + tl(QVL.panel));
      qvl.title = QVL.note + " (xai-org/x-algorithm at " + QVL.verifiedAt + ", " +
        QVL.verifiedAsOf + ": " + QVL.sources.map(function (s) {
          return s.split(" (")[0];
        }).join(", ") + ")";
      sec1.appendChild(qvl);
    }
    if (result.features.hasCommunityNote) {
      sec1.appendChild(el("div", "bangermeter-fineprint",
        "Community Note effect sourced from: X's own A/B test (25–34% fewer like/repost decisions), " +
        "Chuai et al. Nature Communications (−61% subsequent reposts), Slaughter et al. PNAS " +
        "(−46% reposts / −44% likes post-attach)."));
    }
    if (result.features.isReply) {
      // Reply-specific scoring facts, all verified against the published repo.
      // The ×0.75 rescorer row above already covers the in-feed discount.
      var RQ = BANGERMETER_CONFIG.sourcedFacts.replyQualityGate;
      sec1.appendChild(el("div", "bangermeter-subhead", t("Reply scoring")));
      // The tooltips are X's own notes and stay English; the row text is translated.
      [
        { mark: "·", text: t("Out-of-network, this reply never reaches For You at all — replies from unfollowed accounts are hard-filtered, not down-weighted."),
          tip: BANGERMETER_CONFIG.sourcedFacts.oonReplyFilter.note + " (" +
            BANGERMETER_CONFIG.sourcedFacts.oonReplyFilter.source + ")" },
        { mark: "·", text: t("No mutual-follow boost here: the +{boost} reply boost needs an ORIGINAL post — replies are ineligible.",
            { boost: BANGERMETER_CONFIG.bidirectionalFollowReplyBoost.toFixed(1) }),
          tip: "bidirectional_boost_eligible requires in_reply_to_tweet_id to be none " +
            "(bidirectional_boost_eligible, xai-value-model/inputs.rs). " + BANGERMETER_CONFIG.heads.reply.note },
        { mark: "·", text: t("Replying to an account over {k}K followers? A Grok model scores the reply {min}–{max}; a {min} applies the {label} label (duration unpublished).",
            { k: RQ.followerThreshold / 1000, min: RQ.scoreMin, max: RQ.scoreMax, label: RQ.zeroScoreLabel }),
          tip: RQ.note + " Signals it is shown: " + RQ.signals.join("; ") + ". (" + RQ.source + ")" },
        { mark: "·", text: t("Where this reply SORTS inside the thread is not something anyone outside X can score — that ranker is not open-sourced."),
          tip: BANGERMETER_CONFIG.sourcedFacts.conversationRanker.note },
        { mark: "·", text: t("Replies are filtered out of X's Grok “banger” pipeline before it runs — it only ever evaluates original posts."),
          tip: "grox/flows/upa/task_filter.py — TaskInitialBangerFilter rejects any post with ancestors." }
      ].forEach(function (r) {
        var rrow = el("div", "bangermeter-mod");
        rrow.appendChild(el("span", "bangermeter-mod-dir", r.mark));
        rrow.appendChild(el("span", "bangermeter-mod-label", r.text));
        rrow.title = r.tip;
        sec1.appendChild(rrow);
      });
    }

    var d1 = mathDetails();
    var scoreMath = t("Score = Σ(weight × P) over the Phoenix heads, then offset_score (xai-value-model/scoring.rs), × rescorers, normalized so a median post = 50 (√ curve, capped at 100). Raw: {raw}",
      { raw: result.content.raw.toFixed(4) });
    if (result.content.netNegative) {
      scoreMath += " — " + t("NET NEGATIVE: X rescales any post whose weighted sum goes below zero into [0, {ceiling}), which puts it under every positive-scoring post in the feed.",
        { ceiling: (BANGERMETER_CONFIG.weightSums.negative / BANGERMETER_CONFIG.weightSums.total *
          BANGERMETER_CONFIG.negativeScoresOffset).toFixed(6) });
    }
    d1.appendChild(el("div", "bangermeter-fineprint", scoreMath));
    contributionList(d1, result.content.contributions);
    sec1.appendChild(d1);
    panel.appendChild(sec1);

    // ── Earned engagement (plain English; math collapsed) ──
    var sec2 = el("div", "bangermeter-panel-section");
    if (result.engagement.available) {
      sectionScoreRow(sec2, t("Earned engagement"), result.engagement.score, null);
      subtitle(sec2, t("How the algorithm values what this post actually earned, from {views} views. 50 = the median rate measured across {n} real timeline posts.",
        { views: result.engagement.views.toLocaleString(), n: BANGERMETER_CONFIG.observedRates.n }));

      var counts = result.features.counts || {};
      var syncDate = BANGERMETER_CONFIG.paramRsLastSync.slice(0, 10);
      // Each row counts its own noun: Japanese has no plural, English does.
      [
        { icon: "reply", n: counts.replies,
          count: function (n) { return n === 1 ? t("{n} reply", { n: n }) : t("{n} replies", { n: n.toLocaleString() }); },
          worth: replyWorthText(),
          tip: BANGERMETER_CONFIG.heads.reply.note },
        { icon: "repost", n: counts.retweets,
          count: function (n) { return n === 1 ? t("{n} repost", { n: n }) : t("{n} reposts", { n: n.toLocaleString() }); },
          worth: t("each worth {likes} likes", { likes: likesEquiv(BANGERMETER_CONFIG.heads.retweet.weight) }),
          tip: t("Weight {w} vs {like} for a like (param.rs, {date} sync). A ratio of coefficients on same-denominator rates — meaningful inside this score, and only here. X warns that weight ratios are NOT count equivalences in general; see the fine print below.",
            { w: BANGERMETER_CONFIG.heads.retweet.weight, like: BANGERMETER_CONFIG.heads.favorite.weight, date: syncDate }) },
        { icon: "like", n: counts.likes,
          count: function (n) { return n === 1 ? t("{n} like", { n: n }) : t("{n} likes", { n: n.toLocaleString() }); },
          worth: t("the baseline unit"),
          tip: t("Weight {w} (param.rs, {date} sync)", { w: BANGERMETER_CONFIG.heads.favorite.weight, date: syncDate }) },
        { icon: "bookmark", n: counts.bookmarks,
          count: function (n) { return n === 1 ? t("{n} bookmark", { n: n }) : t("{n} bookmarks", { n: n.toLocaleString() }); },
          worth: t("not a scored action — X publishes no bookmark weight"),
          tip: BANGERMETER_CONFIG.unweightedSignals.bookmark.note }
      ].forEach(function (r) {
        if (r.n == null) return;
        var row = el("div", "bangermeter-plainrow");
        row.appendChild(icon(r.icon));
        row.appendChild(el("span", null, r.count(r.n)));
        row.appendChild(el("span", "bangermeter-worth", "— " + r.worth));
        row.title = r.tip;
        sec2.appendChild(row);
      });

      if (result.engagement.smoothingNote) {
        sec2.appendChild(el("div", "bangermeter-fineprint",
          t("Only {views} views — rates are smoothed toward the median (empirical Bayes, K={k}), so small samples can't spike or tank the score.",
            { views: result.engagement.views.toLocaleString(),
              k: BANGERMETER_CONFIG.engagementShrinkage.pseudoViews.toLocaleString() })));
      }
      result.engagement.rescorers.forEach(function (r) {
        var rrow = el("div", "bangermeter-rescorer",
          (r.factor >= 1 ? "▲ " : "▼ ") + plainRescorerText(r));
        rrow.title = rescorerLabel(r);
        sec2.appendChild(rrow);
      });

      var d2 = mathDetails();
      d2.appendChild(el("div", "bangermeter-fineprint",
        t("Engagement rates = count ÷ views, smoothed toward the median with K={k} pseudo-views (empirical Bayes), then run through the same weighted-sum formula. Raw: {raw}",
          { k: BANGERMETER_CONFIG.engagementShrinkage.pseudoViews.toLocaleString(), raw: result.engagement.raw.toFixed(4) })));
      contributionList(d2, result.engagement.contributions);
      d2.appendChild(el("div", "bangermeter-fineprint",
        t("Scored from the three heads a browser can see: likes ({like}), replies ({reply}), reposts ({repost}). The other {others} heads — shares ({share} / {dm} / {copy}), follows ({follow}), clicks, dwell time and the negatives ({low} to {high}) — need Phoenix's predictions, not counts.",
          { like: BANGERMETER_CONFIG.heads.favorite.weight, reply: result.engagement.replyWeight,
            repost: BANGERMETER_CONFIG.heads.retweet.weight,
            share: BANGERMETER_CONFIG.heads.share.weight,
            dm: BANGERMETER_CONFIG.heads.share_via_dm.weight,
            copy: BANGERMETER_CONFIG.heads.share_via_copy_link.weight,
            follow: BANGERMETER_CONFIG.heads.follow_author.weight,
            low: String(BANGERMETER_CONFIG.heads.not_dwelled.weight).replace("-", "−"),
            high: String(BANGERMETER_CONFIG.heads.report.weight).replace("-", "−"),
            others: Object.keys(BANGERMETER_CONFIG.heads).length - 3 })));
      sec2.appendChild(d2);
    } else {
      sec2.appendChild(el("div", "bangermeter-panel-scorelabel", t("Earned engagement")));
      sec2.appendChild(el("div", "bangermeter-sub",
        t("Can't score this one — the view count isn't visible, so there's nothing to compute rates from.")));
    }
    panel.appendChild(sec2);

    // ── Context footer ──
    var sec3 = el("div", "bangermeter-panel-section");
    if (result.ageDecay) {
      var ageText = result.ageDecay.minutes < 90
        ? t("{n} min", { n: Math.round(result.ageDecay.minutes) })
        : t("{n} h", { n: (result.ageDecay.minutes / 60).toFixed(1) });
      var fresh = el("div", "bangermeter-context");
      fresh.appendChild(icon("clock"));
      fresh.appendChild(el("span", null,
        t("Freshness: ×{factor} at {age} old — posts fade over ~6 hours, never below ×0.60",
          { factor: result.ageDecay.factor.toFixed(2), age: ageText })));
      fresh.title = "Earlybird age-decay sigmoid: base 0.6, halflife 360 min, slope 0.003";
      sec3.appendChild(fresh);
    }
    // Author-diversity attenuation — the per-slate cadence cap the production
    // rescoring chain applies unconditionally. Reported as context, not applied
    // to the score: the multiplier is slate-relative and viewer-specific.
    var slateK = authorSlateRank(article, features.authorHandle);
    if (slateK >= 1) {
      var dmul = BangermeterEngine.diversityMultiplier(slateK);
      var drow = el("div", "bangermeter-rescorer", "▼ " +
        t("Posting cadence: post #{n} from this author in the loaded stretch of feed — production attenuates it ×{mult} (author diversity)",
          { n: slateK + 1, mult: dmul.toFixed(2) }));
      drow.title = "diversity_multiplier(k=" + slateK + ") = (1 − floor) × decay^k + floor, with " +
        "decay 0.5 and floor 0.25 (xai-value-model/scoring.rs; flag-gated behind EnableAuthorDiversity, " +
        "which ships true — when enabled it applies to every candidate). Only currently rendered " +
        "posts are counted, so the true rank can be higher. Not applied to the score above — it " +
        "is slate-relative and viewer-specific.";
      sec3.appendChild(drow);
    }
    if (result.features.isVerified && !settings.applyVerifiedBoost2023) {
      var vNote = el("div", "bangermeter-fineprint",
        t("Verified author: 2023-era code boosted verified posts ×4 in-network / ×2 out-of-network. No such multiplier appears anywhere in the Aug 2026 release. Not applied to this score — enable “2023 verified boost” in the popup to simulate that era."));
      sec3.appendChild(vNote);
    }

    // What the Aug 13, 2026 release actually says. Every WEIGHT here is read
    // from the transcribed param.rs table; the ratios are arithmetic on those
    // weights, and they describe value PER EVENT, not how often the event
    // happens. The closing note keeps that distinction visible, because a
    // heavy weight on a rare action is not the same as a big lever.
    var H = BANGERMETER_CONFIG.heads;
    var F = BANGERMETER_CONFIG.sourcedFacts;
    var d4 = mathDetails(t("What X's published weights actually say"));
    var AD = BANGERMETER_CONFIG.rescorers.authorDiversity;
    var dm = BangermeterEngine.diversityMultiplier;
    [
      ["▲", t("Copying a post's link carries {w}, the heaviest positive coefficient X publishes. It is also one of the rarest things a reader does — which is part of why the number is that large.",
        { w: H.share_via_copy_link.weight })],
      ["▲", t("Sharing to DMs carries {dm}, the same coefficient as a reply. The share menu itself carries {share}. Musk called DM-forwarding “one of the strongest signals”; the 2026 file finally puts a number on it.",
        { dm: H.share_via_dm.weight, share: H.share.weight })],
      ["▲", t("A reply from someone you mutually follow is worth {mutual}, not {reply} — but only on original posts, never on replies or reposts.",
        { mutual: H.reply.weight + BANGERMETER_CONFIG.bidirectionalFollowReplyBoost, reply: H.reply.weight })],
      ["▲", t("Gaining a follower off a post pays {w}.", { w: H.follow_author.weight })],
      ["▲", t("Opening a link pays {w}. Small, but the “links get zero credit” story is now provably wrong.",
        { w: H.open_link.weight })],
      ["·", t("Profile clicks pay NOTHING ({w}). The 2023 table paid 12.0 for a profile-click-and-engage — that head has been zeroed out.",
        { w: H.profile_click.weight })],
      ["·", t("Bookmarks have no head at all — they are not a scored action in 2026.")],
      ["▼", t("Scrolling straight past costs {w}. Tiny per impression, but it happens on most of them.",
        { w: H.not_dwelled.weight })],
      ["▼", t("Muting ({mute}) hurts nearly twice as much as blocking ({block}). Reporting costs {report}.",
        { mute: H.mute_author.weight, block: H.block_author.weight, report: H.report.weight })],
      ["▼", t("Any post whose weighted sum goes net-negative is rescaled below every positive post, no matter what else it earned.")],
      // The multipliers come from the decay and floor X ships, not typed figures.
      ["▼", t("Posting again while your last post is still in the same feed slate costs the newer one: an author's 2nd post in the slate runs ×{second}, the 3rd ×{third}, decaying to a ×{floor} floor (author diversity — decay {decay}, floor {floor}, shipped on by default).",
        { second: Number(dm(1).toFixed(3)), third: dm(2).toFixed(2), floor: AD.floor, decay: AD.decay })],
      ["·", t("Grok's “banger” pipeline only ever looks at original posts — replies and protected accounts are filtered out before it runs.")],
      ["·", t("Engagement only counts if the post reached the reader through their Home Timeline. Opening a link someone sent has no ranking impact — so passing your own post round a group chat does nothing for reach.")],
      ["·", t("A Report's baseline probability is over 1,000× lower than a Like's. That is WHY its coefficient is {w}, and why dividing it by the like weight gives a number that means nothing.",
        { w: H.report.weight })],
      ["·", t("Mass block/report campaigns don't straightforwardly bury a post. Predictions are per-viewer and personalized, so brigading mostly shifts what gets recommended to people like the brigaders.")],
      ["▲", t("Holding a reader for {seconds} seconds pays a flat {dwell}, on top of the {perSecond}/second dwell-time term. X turned this head on in August 2026 — it paid nothing before. Ten seconds is a bar, not a slope: nine seconds earns none of it.",
        { seconds: F.dwellMark.seconds, dwell: H.dwell.weight, perSecond: H.cont_dwell_time.weight })],
      ["▼", t("Video-quality-view now pays {vqv}. It was 0.05 until August 2026, so finishing a clip no longer earns anything directly — though video still clears the {seconds}-second dwell bar easily.",
        { vqv: H.vqv.weight, seconds: F.dwellMark.seconds })],
      ["·", t("If you have {cap} followers or fewer, at most one original post per request can be lifted to about slot {slot} of the feed — but only while it is under {hours}h old and still under {impressions} Home impressions. Among the posts that qualify, early likes per impression pick a shortlist of two and the model's score picks the winner. One post per request, not per author.",
        { cap: F.authorColdStart.followerCap.toLocaleString(), slot: F.authorColdStart.slotMin,
          hours: F.authorColdStart.maxPostAgeHours, impressions: F.authorColdStart.impressionThreshold.toLocaleString() })],
      ["·", t("X sends the ranker seven facts about your content: video, longest video length, photo, media count, weighted text length, NEWLINE COUNT, and whether there's a link — though no published model code reads them yet. A link counts as {urlLen} characters no matter how long it is, and an image's own t.co doesn't count as a link at all.",
        { urlLen: F.contentFeatures.urlWeightedLen })]
    ].forEach(function (line) {
      var mark = line[0];
      var row = el("div", "bangermeter-mod");
      row.appendChild(el("span", "bangermeter-mod-dir" +
        (mark === "▼" ? " bangermeter-down" : mark === "▲" ? " bangermeter-up" : ""), mark));
      row.appendChild(el("span", "bangermeter-mod-label", line[1]));
      d4.appendChild(row);
    });
    d4.appendChild(el("div", "bangermeter-fineprint",
      tl(BANGERMETER_CONFIG.weightsMeaningNote) + " " +
      t("These are values per event, not per post: a heavy weight on a rare action still moves fewer posts than a light weight on a common one. Only likes, replies and reposts above come from this post's real counts — the rest need Phoenix's own predictions, so they inform what you read here without entering the score above.")));
    sec3.appendChild(d4);

    // The body stays English: it carries X's weekly changelog.
    var d3 = mathDetails(t("About these scores"));
    d3.appendChild(el("div", "bangermeter-fineprint",
      "Weights: " + BANGERMETER_CONFIG.weightsSnapshot + ". X states these are kept in sync with " +
      "the live production configuration by cron, which makes them the first ranking weights ever " +
      "published as current rather than historical."));
    d3.appendChild(el("div", "bangermeter-fineprint",
      "The weighted sum modeled here is now the only scoring mode X publishes. Two alternatives " +
      "(dwell-regret, with far deeper negatives) existed in the same code until September 18, " +
      "2026, when X deleted them along with the switch that chose between them. Relative score, " +
      "not predicted reach."));
    sec3.appendChild(d3);
    panel.appendChild(sec3);

    document.body.appendChild(panel);
    positionPanel(panel);

    setTimeout(function () {
      document.addEventListener("click", outsideClose, true);
      document.addEventListener("keydown", escClose, true);
    }, 0);
    // Move focus into the dialog for keyboard users
    try { close.focus({ preventScroll: true }); } catch (e) { /* focus optional */ }
  }

  // The panel docks to the BOTTOM-RIGHT of the viewport rather than to the badge
  // that opened it. Anchoring to the badge meant the panel landed on top of the
  // post being explained — you could not read the post and its breakdown at the
  // same time — and the available height was whatever happened to be left above
  // or below the badge, which on a mid-screen post was not enough for the panel
  // to open fully. Docked, it always gets the same generous height and never
  // covers the thing it is describing.
  var PANEL_MARGIN = 16;
  function positionPanel(panel) {
    var vw = window.innerWidth, vh = window.innerHeight;
    // Leave room for the margin top and bottom; the panel scrolls past that.
    var avail = Math.max(160, vh - PANEL_MARGIN * 2);
    panel.style.maxHeight = avail + "px";
    var w = panel.offsetWidth, h = panel.offsetHeight;
    // max-height governs the CONTENT box, so the 3px borders and the 8px bottom
    // padding land outside it and the panel measures ~14px taller than asked.
    // Give that back rather than eating into the bottom margin.
    if (h > avail) {
      panel.style.maxHeight = Math.max(160, avail - (h - avail)) + "px";
      h = panel.offsetHeight;
    }
    // Clamp rather than assume it fits: a narrow window can be smaller than the
    // panel's own width, and a negative offset would push it off-screen left.
    var left = Math.max(PANEL_MARGIN, vw - w - PANEL_MARGIN);
    var top = Math.max(PANEL_MARGIN, vh - h - PANEL_MARGIN);
    panel.style.left = left + "px";
    panel.style.top = top + "px";
  }

  // Keep it docked when the window changes size or the page scrolls the layout
  // out from under it. Cheap enough to run directly — there is only ever one panel.
  function repositionPanel() {
    var panel = document.querySelector(".bangermeter-panel");
    if (panel) positionPanel(panel);
  }

  function outsideClose(ev) {
    if (!panel || panel.contains(ev.target)) return;
    // Let a badge click reach the badge, which decides whether to toggle shut or
    // switch posts. Closing here first would make the toggle impossible: the
    // panel would already be gone by the time the badge could tell it was open.
    if (ev.target && ev.target.closest && ev.target.closest(".bangermeter-badge")) return;
    closePanel();
  }
  function escClose(ev) { if (ev.key === "Escape") closePanel(); }
  function closePanel() {
    var hadPanel = !!panel;
    if (panel) { panel.remove(); panel = null; }
    document.removeEventListener("click", outsideClose, true);
    document.removeEventListener("keydown", escClose, true);
    // Return focus to the badge that opened the dialog
    if (hadPanel && lastBadgeFocus && lastBadgeFocus.isConnected) {
      try { lastBadgeFocus.focus({ preventScroll: true }); } catch (e) { /* optional */ }
    }
    lastBadgeFocus = null;
  }

  // ── compose-box draft meter ───────────────────────────────────────────────

  // Is this composer writing a REPLY? Locale-independent signals first, the
  // localized marker as backup. This used to be hardcoded false, which scored
  // every reply draft as an original — hiding the ×0.75 discount every
  // in-network reply actually takes.
  //
  // The marker fallback must never read text that can LEGITIMATELY carry a
  // reply phrase without this draft being a reply: the draft's own words
  // ("…yanıt olarak…" mid-sentence in Turkish), and a quoted post's card,
  // which shows the QUOTED post's own "Replying to" line. Lines from those
  // subtrees are excluded before matching.
  function markerOutsideDraft(scope, editorHost) {
    var excluded = {};
    var excludeEls = [editorHost];
    scope.querySelectorAll('article, div[role="link"]').forEach(function (n) {
      excludeEls.push(n);
    });
    excludeEls.forEach(function (n) {
      if (!n) return;
      (n.innerText || "").split("\n").forEach(function (l) { excluded[l.trim()] = true; });
    });
    var lines = (scope.innerText || "").slice(0, 400).split("\n");
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (excluded[line]) continue;
      if (BangermeterEngine.replyMarkerIn(line)) return true;
    }
    return false;
  }

  function composerIsReply(editor) {
    var host = editor.closest('div[data-testid^="tweetTextarea"]') || editor;
    var dialog = editor.closest('[role="dialog"]');
    if (dialog) {
      // An embedded post decides it outright: a reply modal shows the parent
      // ABOVE the composer, a quote modal embeds the quoted post BELOW it.
      // DOM order separates the two without any locale knowledge — and when
      // an article is present the marker fallback must NOT run, because a
      // quote modal's card renders the quoted post's own reply line.
      var art = dialog.querySelector('article');
      if (art) {
        return !!(art.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING);
      }
      return markerOutsideDraft(dialog, host);
    }
    // The inline composer on a post's detail page is always the reply box.
    if (BangermeterEngine.surfaceFromPath(location.pathname) === "conversation") return true;
    // Inline elsewhere: look for the marker in the composer's own cell.
    var cell = editor.closest('[data-testid="cellInnerDiv"]');
    if (cell) return markerOutsideDraft(cell, host);
    return false;
  }

  // isReply is decided ONCE per composer (in ensureMeter) and passed in: a
  // reply box stays a reply box for its lifetime, and the detection walks
  // innerText, which is not something to repeat on every keystroke.
  function draftFeatures(editor, text, isReply) {
    var composeRoot = editor.closest('div[data-testid^="tweetTextarea"]');
    var scope = (composeRoot && composeRoot.parentElement && composeRoot.parentElement.parentElement) || document;
    var hasImage = !!scope.querySelector('[data-testid="attachments"] img');
    var hasVideo = !!scope.querySelector('[data-testid="attachments"] video');
    var hashtagCount = BangermeterEngine.countDraftHashtags(text);
    var hasExternalLink = /https?:\/\/\S+|\w+\.[a-z]{2,}\/\S*/i.test(text);
    return {
      text: text,
      hasVideo: hasVideo,
      hasImage: hasImage,
      hasExternalLink: hasExternalLink,
      hashtagCount: hashtagCount,
      isReply: isReply === true,
      isThreadStarter: /🧵/.test(text) || /(^|\s)1\/\d+/.test(text)
    };
  }

  // Live meters, so scroll/resize can reposition them and drop dead ones.
  var meters = [];

  // The full composer, not just the text area. The editor's bottom edge sits
  // ABOVE the toolbar and the Post button, so anchoring to it and adding a gap
  // lands the chip directly on those controls. Walk up to the block that also
  // contains the toolbar and use the union.
  function composerRect(editor) {
    var r = editor.getBoundingClientRect();
    var node = editor;
    for (var i = 0; i < 6 && node.parentElement; i++) {
      node = node.parentElement;
      if (node.querySelector('[data-testid="toolBar"], [data-testid^="tweetButton"]')) {
        var b = node.getBoundingClientRect();
        if (b.width > 0 && b.height > 0) {
          return { top: Math.min(r.top, b.top), bottom: Math.max(r.bottom, b.bottom),
                   left: Math.min(r.left, b.left), right: Math.max(r.right, b.right) };
        }
        break;
      }
    }
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  }

  // Place the chip ABOVE the composer by default. Below is where every control
  // lives — toolbar, Post button, and in a reply the action row of the post
  // being replied to — so below is only a fallback when there is no room above.
  function positionMeter(entry) {
    var editor = entry.editor, meter = entry.meter;

    // Gone from the DOM: drop it.
    if (!editor.isConnected) { meter.remove(); return false; }

    // Emptied without an input event — which is exactly what X does when a post
    // is sent. Nothing fires, so without this the chip lingers showing the score
    // of a post that is already gone.
    if ((editor.innerText || "").trim() === "") {
      meter.classList.add("bangermeter-hidden");
      return true;
    }
    if (meter.classList.contains("bangermeter-hidden")) return true;

    var r = composerRect(editor);
    var vw = window.innerWidth, vh = window.innerHeight;
    if (r.bottom - r.top === 0 && r.right - r.left === 0) {
      meter.style.visibility = "hidden";
      return true;
    }

    // Always write a position, even when about to hide: a fixed element with no
    // top/left falls back to its static position, which for a body child is
    // somewhere down the document.
    var mw = meter.offsetWidth || 260;
    var mh = meter.offsetHeight || 30;
    var GAP = 8;
    var below = false;
    var top = r.top - mh - GAP;                        // above the whole composer
    if (top < GAP) { top = r.bottom + GAP; below = true; } // no room up there — go below it
    top = Math.max(GAP, Math.min(top, vh - mh - GAP)); // clamp into the viewport
    // Below the composer is where X's own controls live. The clickable chips
    // (+ compare, variants) go inert there so a floating chip can never sit
    // over the Reply button and swallow its click.
    meter.classList.toggle("bangermeter-meter-below", below);
    var left = Math.max(GAP, Math.min(r.left, vw - mw - GAP));
    meter.style.top = top + "px";
    meter.style.left = left + "px";

    // No visible composer, no chip.
    meter.style.visibility = (r.bottom < 0 || r.top > vh) ? "hidden" : "";
    return true;
  }

  function repositionMeters() {
    meters = meters.filter(positionMeter);
  }

  // Draft comparison — up to three saved variants (A/B/C) per composer, held
  // in memory only: nothing a draft says is ever written to storage. The chip
  // shows each saved score next to the live one so a rewrite can be judged
  // before posting.
  var VARIANT_CAP = 3;

  function renderVariants(entry) {
    var strip = entry.meter.querySelector(".bangermeter-compare");
    strip.textContent = "";
    if (!entry.variants.length) { strip.classList.add("bangermeter-hidden"); return; }
    strip.classList.remove("bangermeter-hidden");
    var best = Math.max.apply(null, entry.variants.map(function (v) { return v.score; }));
    entry.variants.forEach(function (v, i) {
      var chip = el("button", "bangermeter-variant" +
        (v.score === best ? " bangermeter-variant-best" : ""),
        String.fromCharCode(65 + i) + " " + v.score);
      chip.type = "button";
      chip.title = t("“{snippet}”\nClick to remove this saved variant.", { snippet: v.snippet });
      chip.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        entry.variants.splice(i, 1);
        renderVariants(entry);
        repositionMeters();
      });
      strip.appendChild(chip);
    });
  }

  function ensureMeter(editor) {
    for (var i = 0; i < meters.length; i++) {
      if (meters[i].editor === editor) return meters[i];
    }
    var meter = el("div", "bangermeter-meter");
    meter.setAttribute("role", "img");
    var host = editor.closest('div[data-testid^="tweetTextarea"]');
    var testid = editor.getAttribute("data-testid") || (host && host.getAttribute("data-testid"));
    if (testid) meter.setAttribute("data-bm-for", testid);
    var bar = el("div", "bangermeter-meter-track");
    bar.setAttribute("aria-hidden", "true");
    bar.appendChild(el("div", "bangermeter-meter-fill"));
    meter.appendChild(bar);
    meter.appendChild(el("span", "bangermeter-meter-score", ""));
    meter.appendChild(el("span", "bangermeter-meter-hints", ""));

    var entry = { editor: editor, meter: meter, variants: [], last: null,
      isReply: composerIsReply(editor) };
    var save = el("button", "bangermeter-meter-save", t("+ compare"));
    save.type = "button";
    save.title = t("Save this draft's score as a variant (up to three). Rewrite, then compare the saved scores side by side. Variants live in memory only and vanish with the page.");
    save.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (!entry.last) return;
      if (entry.variants.length >= VARIANT_CAP) entry.variants.shift();
      entry.variants.push(entry.last);
      renderVariants(entry);
      repositionMeters();
    });
    meter.appendChild(save);
    meter.appendChild(el("span", "bangermeter-compare bangermeter-hidden", ""));

    // Pinned to <body> so no ancestor of the composer can clip or cover it.
    document.body.appendChild(meter);
    meters.push(entry);
    return entry;
  }

  function updateMeter(editor) {
    if (!settings.scoreDrafts) return;
    var entry = ensureMeter(editor);
    if (!entry) return;
    var meter = entry.meter;
    // Read innerText once per keystroke (it forces layout) and pass it down.
    var text = editor.innerText || "";
    if (text.trim().length === 0) {
      meter.classList.add("bangermeter-hidden");
      pastedEditors.delete(editor);   // a cleared draft starts fresh
      return;
    }
    meter.classList.remove("bangermeter-hidden");
    meter.setAttribute("lang", I18N.getLanguage());
    applyTheme(meter);
    // Match the composer's own width so the chip reads as part of it.
    var hostRect = (editor.closest('div[data-testid^="tweetTextarea"]') || editor)
      .getBoundingClientRect();
    if (hostRect.width > 120) meter.style.maxWidth = Math.round(hostRect.width) + "px";

    var feats = draftFeatures(editor, text, entry.isReply);
    var result = BangermeterEngine.contentScore(feats, settings);
    // A snapshot the "+ compare" button can save. Only the score and a short
    // snippet — draft text stays out of storage entirely.
    var snip = text.replace(/\s+/g, " ").trim();
    entry.last = { score: result.score, snippet: snip.length > 40 ? snip.slice(0, 39) + "…" : snip };
    meter.setAttribute("aria-label", t("Bangermeter draft score {score} out of 100", { score: result.score }));
    var fill = meter.querySelector(".bangermeter-meter-fill");
    fill.style.width = result.score + "%";
    fill.className = "bangermeter-meter-fill bangermeter-fill-" + scoreLevel(result.score);

    var scoreEl = meter.querySelector(".bangermeter-meter-score");
    scoreEl.textContent = "";
    scoreEl.appendChild(icon("bolt"));
    scoreEl.appendChild(document.createTextNode(String(result.score)));

    var hintsEl = meter.querySelector(".bangermeter-meter-hints");
    hintsEl.textContent = "";
    if (feats.isReply) {
      var replyChip = el("span", "bangermeter-down", "▼ " + t("Reply ×0.75"));
      replyChip.title = t("This draft is a reply. In-network replies take the same ×0.75 rescoring factor as out-of-network posts (oon_applies, xai-value-model/scoring.rs) — already reflected in the score. Replies are also excluded from the mutual-follow reply boost and from Grok's banger pipeline.");
      hintsEl.appendChild(replyChip);
      if (pastedEditors.has(editor)) {
        var pasteChip = el("span", null, "· " + t("pasted text"));
        pasteChip.title = t("You pasted into this reply. X's reply-quality scorer is shown an is_pasted flag when scoring replies to accounts over {k}K followers (grox/core/lm/thread.py). What the withheld rubric does with it is unpublished — this chip is informational, and the score above does not move on it.",
          { k: BANGERMETER_CONFIG.sourcedFacts.replyQualityGate.followerThreshold / 1000 });
        hintsEl.appendChild(pasteChip);
      }
    }
    result.modifiers
      .filter(function (m) { return m.factor != null || m.id === "has_video"; })
      .forEach(function (m) {
        var bad = (m.factor != null && m.factor < 1) ||
          m.id === "engagement_bait" || m.id === "all_caps_shout";
        hintsEl.appendChild(el("span", bad ? "bangermeter-down" : "bangermeter-up",
          (bad ? "▼ " : "▲ ") + tl(m.label)));
      });

    repositionMeters();
  }

  document.addEventListener("input", function (ev) {
    var editor = ev.target && ev.target.closest &&
      ev.target.closest('div[data-testid^="tweetTextarea"] [contenteditable="true"], [data-testid^="tweetTextarea"][contenteditable="true"]');
    if (editor) updateMeter(editor);
  }, true);

  // X's reply-quality scorer is shown an is_pasted flag (grox thread renderer).
  // The rubric's direction is withheld, so this only ever surfaces as a neutral
  // informational chip on reply drafts — never as a score change.
  var pastedEditors = new WeakSet();
  document.addEventListener("paste", function (ev) {
    var editor = ev.target && ev.target.closest &&
      ev.target.closest('div[data-testid^="tweetTextarea"] [contenteditable="true"], [data-testid^="tweetTextarea"][contenteditable="true"]');
    if (editor) pastedEditors.add(editor);
  }, true);

  // The composer moves under the meter constantly: the dialog body scrolls as
  // the draft grows, the timeline scrolls behind it, and the window resizes.
  // capture:true so scrolls inside X's own overflow containers are seen too.
  var reposTimer = null;
  function scheduleReposition() {
    if (reposTimer) return;
    reposTimer = requestAnimationFrame(function () {
      reposTimer = null;
      repositionMeters();
      // The panel is viewport-docked, so only a resize can move it — but it
      // rides the same rAF as the meters rather than taking its own listener.
      repositionPanel();
    });
  }
  window.addEventListener("scroll", scheduleReposition, { capture: true, passive: true });
  window.addEventListener("resize", scheduleReposition, { passive: true });

  // ── scanning loop ─────────────────────────────────────────────────────────

  function scan() {
    scanTimer = null;
    if (settings.showBadges) {
      var articles = document.querySelectorAll('article[data-testid="tweet"]');
      articles.forEach(function (article) {
        var stamped = article.getAttribute("data-bangermeter");
        if (!stamped) { renderBadge(article); return; }
        // Fallback stamp means the tweet ID couldn't be resolved — treat as
        // always-stale so virtualized-list recycling can't pin an old score.
        if (stamped === "scored") { renderBadge(article); return; }
        // Virtualized list reuse: re-render when the underlying tweet changed
        var timeLink = article.querySelector('a[href*="/status/"] time');
        if (timeLink) {
          var href = timeLink.parentElement.getAttribute("href") || "";
          var m = href.match(/status\/(\d+)/);
          if (m && m[1] !== stamped) renderBadge(article);
        }
      });
    }
    if (settings.scoreDrafts) {
      document.querySelectorAll('div[data-testid^="tweetTextarea"] [contenteditable="true"]')
        .forEach(function (editor) { updateMeter(editor); });
    } else {
      meters.forEach(function (e) { e.meter.remove(); });
      meters = [];
    }
    // Sweep every tracked meter, not just the ones with a live editor on screen.
    // Sending a post makes X REPLACE the editor element, so the old entry is
    // orphaned — and the loop above only visits editors that currently exist,
    // which is why a sent post used to leave its chip on screen indefinitely.
    repositionMeters();
  }

  function scheduleScan() {
    if (scanTimer != null) return;
    scanTimer = setTimeout(scan, 350);
  }

  function fullRescan() {
    document.querySelectorAll("[data-bangermeter]").forEach(function (a) {
      a.removeAttribute("data-bangermeter");
    });
    scheduleScan();
  }

  var observer = new MutationObserver(scheduleScan);
  observer.observe(document.body, { childList: true, subtree: true });
  scheduleScan();
})();
