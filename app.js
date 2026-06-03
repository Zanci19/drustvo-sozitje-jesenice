import { firebaseConfig } from "./firebase-config.js";

const FIREBASE_VERSION = "10.12.5";
const PLACEHOLDER_TEXT = "Text";

const elements = {
    articleForm: document.querySelector("#articleForm"),
    articlesList: document.querySelector("#articlesList"),
    questionForm: document.querySelector("#questionForm"),
    forumList: document.querySelector("#forumList"),
    storageStatus: document.querySelector("#storageStatus"),
    searchForm: document.querySelector("#siteSearch"),
    searchInput: document.querySelector("#searchInput")
};

const state = {
    mode: "local",
    query: "",
    articles: [],
    articleComments: new Map(),
    questions: [],
    replies: new Map(),
    articleCommentUnsubs: new Map(),
    replyUnsubs: new Map(),
    firebase: null
};

const localStore = {
    read() {
        const fallback = {
            articles: [],
            articleComments: {},
            questions: [],
            replies: {}
        };

        try {
            return JSON.parse(localStorage.getItem("sozitje-jesenice-data")) || fallback;
        } catch {
            return fallback;
        }
    },
    write(data) {
        localStorage.setItem("sozitje-jesenice-data", JSON.stringify(data));
    }
};

init();

async function init() {
    elements.articleForm.date.valueAsDate = new Date();
    bindStaticForms();

    if (hasFirebaseConfig(firebaseConfig)) {
        try {
            await initFirebase();
            elements.storageStatus.textContent = "Firebase";
            return;
        } catch (error) {
            console.error(error);
            elements.storageStatus.textContent = "Text";
        }
    }

    initLocalMode();
}

function bindStaticForms() {
    elements.articleForm.addEventListener("submit", handleArticleSubmit);
    elements.questionForm.addEventListener("submit", handleQuestionSubmit);
    elements.searchForm.addEventListener("submit", (event) => {
        event.preventDefault();
        state.query = elements.searchInput.value.trim().toLowerCase();
        renderArticles();
        renderForum();
    });
    elements.searchInput.addEventListener("input", () => {
        state.query = elements.searchInput.value.trim().toLowerCase();
        renderArticles();
        renderForum();
    });
}

function hasFirebaseConfig(config) {
    return Boolean(
        config &&
        config.apiKey &&
        config.projectId &&
        !Object.values(config).some((value) => String(value).includes("PASTE_"))
    );
}

async function initFirebase() {
    const [
        appModule,
        firestoreModule,
        storageModule
    ] = await Promise.all([
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`),
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-firestore.js`),
        import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-storage.js`)
    ]);

    const app = appModule.initializeApp(firebaseConfig);
    const db = firestoreModule.getFirestore(app);
    const storage = storageModule.getStorage(app);

    state.mode = "firebase";
    state.firebase = {
        ...firestoreModule,
        ...storageModule,
        db,
        storage
    };

    listenForArticles();
    listenForQuestions();
}

function initLocalMode() {
    state.mode = "local";
    elements.storageStatus.textContent = PLACEHOLDER_TEXT;
    loadLocalState();
    renderArticles();
    renderForum();
}

function loadLocalState() {
    const data = localStore.read();
    state.articles = data.articles || [];
    state.articleComments = new Map(Object.entries(data.articleComments || {}));
    state.questions = data.questions || [];
    state.replies = new Map(Object.entries(data.replies || {}));
}

function saveLocalState() {
    localStore.write({
        articles: state.articles,
        articleComments: Object.fromEntries(state.articleComments),
        questions: state.questions,
        replies: Object.fromEntries(state.replies)
    });
}

async function handleArticleSubmit(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get("image");
    const article = {
        title: clean(data.get("title")),
        date: data.get("date"),
        summary: clean(data.get("summary")) || PLACEHOLDER_TEXT,
        body: clean(data.get("body")),
        imageUrl: "",
        createdAt: Date.now()
    };

    setFormBusy(form, true);

    try {
        if (state.mode === "firebase") {
            await createFirebaseArticle(article, file);
        } else {
            await createLocalArticle(article, file);
        }
        form.reset();
        form.date.valueAsDate = new Date();
    } finally {
        setFormBusy(form, false);
    }
}

async function createFirebaseArticle(article, file) {
    const fb = state.firebase;
    const docRef = await fb.addDoc(fb.collection(fb.db, "articles"), {
        ...article,
        createdAt: fb.serverTimestamp()
    });

    if (file && file.size) {
        const safeName = file.name.replace(/[^\w.\-]+/g, "-");
        const imageRef = fb.ref(fb.storage, `articles/${docRef.id}/${Date.now()}-${safeName}`);
        await fb.uploadBytes(imageRef, file);
        const imageUrl = await fb.getDownloadURL(imageRef);
        await fb.updateDoc(docRef, { imageUrl });
    }
}

async function createLocalArticle(article, file) {
    const id = crypto.randomUUID();
    const imageUrl = file && file.size ? await fileToDataUrl(file) : "";
    state.articles.unshift({
        ...article,
        id,
        imageUrl
    });
    state.articleComments.set(id, []);
    saveLocalState();
    renderArticles();
}

async function handleQuestionSubmit(event) {
    event.preventDefault();

    const form = event.currentTarget;
    const data = new FormData(form);
    const question = {
        author: clean(data.get("author")),
        title: clean(data.get("title")),
        body: clean(data.get("body")),
        createdAt: Date.now()
    };

    setFormBusy(form, true);

    try {
        if (state.mode === "firebase") {
            const fb = state.firebase;
            await fb.addDoc(fb.collection(fb.db, "forumQuestions"), {
                ...question,
                createdAt: fb.serverTimestamp()
            });
        } else {
            const id = crypto.randomUUID();
            state.questions.unshift({ ...question, id });
            state.replies.set(id, []);
            saveLocalState();
            renderForum();
        }
        form.reset();
    } finally {
        setFormBusy(form, false);
    }
}

function listenForArticles() {
    const fb = state.firebase;
    const articleQuery = fb.query(
        fb.collection(fb.db, "articles"),
        fb.orderBy("createdAt", "desc")
    );

    fb.onSnapshot(articleQuery, (snapshot) => {
        state.articles = snapshot.docs.map((docSnap) => normalizeFirebaseDoc(docSnap));
        syncArticleCommentListeners();
        renderArticles();
    });
}

function syncArticleCommentListeners() {
    const fb = state.firebase;
    const liveIds = new Set(state.articles.map((article) => article.id));

    for (const [articleId, unsubscribe] of state.articleCommentUnsubs.entries()) {
        if (!liveIds.has(articleId)) {
            unsubscribe();
            state.articleCommentUnsubs.delete(articleId);
            state.articleComments.delete(articleId);
        }
    }

    for (const article of state.articles) {
        if (state.articleCommentUnsubs.has(article.id)) {
            continue;
        }

        const commentsQuery = fb.query(
            fb.collection(fb.db, "articles", article.id, "comments"),
            fb.orderBy("createdAt", "asc")
        );

        const unsubscribe = fb.onSnapshot(commentsQuery, (snapshot) => {
            state.articleComments.set(article.id, snapshot.docs.map((docSnap) => normalizeFirebaseDoc(docSnap)));
            renderArticleComments(article.id);
        });
        state.articleCommentUnsubs.set(article.id, unsubscribe);
    }
}

function listenForQuestions() {
    const fb = state.firebase;
    const forumQuery = fb.query(
        fb.collection(fb.db, "forumQuestions"),
        fb.orderBy("createdAt", "desc")
    );

    fb.onSnapshot(forumQuery, (snapshot) => {
        state.questions = snapshot.docs.map((docSnap) => normalizeFirebaseDoc(docSnap));
        syncReplyListeners();
        renderForum();
    });
}

function syncReplyListeners() {
    const fb = state.firebase;
    const liveIds = new Set(state.questions.map((question) => question.id));

    for (const [questionId, unsubscribe] of state.replyUnsubs.entries()) {
        if (!liveIds.has(questionId)) {
            unsubscribe();
            state.replyUnsubs.delete(questionId);
            state.replies.delete(questionId);
        }
    }

    for (const question of state.questions) {
        if (state.replyUnsubs.has(question.id)) {
            continue;
        }

        const repliesQuery = fb.query(
            fb.collection(fb.db, "forumQuestions", question.id, "replies"),
            fb.orderBy("createdAt", "asc")
        );

        const unsubscribe = fb.onSnapshot(repliesQuery, (snapshot) => {
            state.replies.set(question.id, snapshot.docs.map((docSnap) => normalizeFirebaseDoc(docSnap)));
            renderQuestionReplies(question.id);
        });
        state.replyUnsubs.set(question.id, unsubscribe);
    }
}

function normalizeFirebaseDoc(docSnap) {
    const data = docSnap.data();
    return {
        ...data,
        id: docSnap.id,
        createdAt: data.createdAt?.toMillis ? data.createdAt.toMillis() : Date.now()
    };
}

function renderArticles() {
    clear(elements.articlesList);
    const articles = filterByQuery(state.articles, ["title", "summary", "body"]);

    if (!articles.length) {
        elements.articlesList.append(emptyState());
        return;
    }

    for (const article of articles) {
        elements.articlesList.append(createArticleCard(article));
        renderArticleComments(article.id);
    }
}

function createArticleCard(article) {
    const card = document.createElement("article");
    card.className = "article-card";
    card.dataset.articleId = article.id;

    const main = document.createElement("div");
    main.className = "article-main";

    const media = article.imageUrl ? document.createElement("img") : document.createElement("div");
    if (article.imageUrl) {
        media.className = "article-image";
        media.src = article.imageUrl;
        media.alt = article.title;
        media.loading = "lazy";
    } else {
        media.className = "article-placeholder";
        media.textContent = PLACEHOLDER_TEXT;
    }

    const content = document.createElement("div");
    const date = document.createElement("time");
    date.className = "article-date";
    date.dateTime = article.date || "";
    date.textContent = formatDate(article.date || article.createdAt);

    const title = document.createElement("h3");
    title.textContent = article.title || PLACEHOLDER_TEXT;

    const summary = document.createElement("p");
    summary.textContent = article.summary || PLACEHOLDER_TEXT;

    const body = document.createElement("p");
    body.className = "article-body";
    body.textContent = article.body || PLACEHOLDER_TEXT;

    content.append(date, title, summary, body);
    main.append(media, content);

    const comments = document.createElement("section");
    comments.className = "comments";
    comments.dataset.commentsFor = article.id;

    card.append(main, comments);
    return card;
}

function renderArticleComments(articleId) {
    const container = document.querySelector(`[data-comments-for="${cssEscape(articleId)}"]`);
    if (!container) {
        return;
    }

    clear(container);
    const heading = document.createElement("h4");
    heading.textContent = "Komentarji";
    const list = document.createElement("div");
    list.className = "comment-list";

    const comments = state.articleComments.get(articleId) || [];
    if (!comments.length) {
        list.append(emptyState());
    } else {
        for (const comment of comments) {
            list.append(createMessage(comment, "comment"));
        }
    }

    const form = createInlineForm({
        authorName: "author",
        bodyName: "body",
        authorPlaceholder: "Text",
        bodyPlaceholder: "Text",
        buttonText: "Dodaj komentar",
        onSubmit: (formData, formEl) => addArticleComment(articleId, formData, formEl)
    });

    container.append(heading, list, form);
}

async function addArticleComment(articleId, formData, form) {
    const comment = {
        author: clean(formData.get("author")),
        body: clean(formData.get("body")),
        createdAt: Date.now()
    };

    if (state.mode === "firebase") {
        const fb = state.firebase;
        await fb.addDoc(fb.collection(fb.db, "articles", articleId, "comments"), {
            ...comment,
            createdAt: fb.serverTimestamp()
        });
    } else {
        const comments = state.articleComments.get(articleId) || [];
        comments.push({ ...comment, id: crypto.randomUUID() });
        state.articleComments.set(articleId, comments);
        saveLocalState();
        renderArticleComments(articleId);
    }

    form.reset();
}

function renderForum() {
    clear(elements.forumList);
    const questions = filterByQuery(state.questions, ["author", "title", "body"]);

    if (!questions.length) {
        elements.forumList.append(emptyState());
        return;
    }

    for (const question of questions) {
        elements.forumList.append(createQuestionCard(question));
        renderQuestionReplies(question.id);
    }
}

function createQuestionCard(question) {
    const item = document.createElement("article");
    item.className = "forum-item";
    item.dataset.questionId = question.id;

    const meta = document.createElement("div");
    meta.className = "forum-meta";
    meta.textContent = `${question.author || PLACEHOLDER_TEXT} · ${formatDate(question.createdAt)}`;

    const title = document.createElement("h3");
    title.textContent = question.title || PLACEHOLDER_TEXT;

    const body = document.createElement("p");
    body.textContent = question.body || PLACEHOLDER_TEXT;

    const replies = document.createElement("section");
    replies.className = "replies";
    replies.dataset.repliesFor = question.id;

    item.append(meta, title, body, replies);
    return item;
}

function renderQuestionReplies(questionId) {
    const container = document.querySelector(`[data-replies-for="${cssEscape(questionId)}"]`);
    if (!container) {
        return;
    }

    clear(container);
    const heading = document.createElement("h4");
    heading.textContent = "Odgovori";
    const list = document.createElement("div");
    list.className = "reply-list";

    const replies = state.replies.get(questionId) || [];
    if (!replies.length) {
        list.append(emptyState());
    } else {
        for (const reply of replies) {
            list.append(createMessage(reply, "reply"));
        }
    }

    const form = createInlineForm({
        authorName: "author",
        bodyName: "body",
        authorPlaceholder: "Text",
        bodyPlaceholder: "Text",
        buttonText: "Odgovori",
        onSubmit: (formData, formEl) => addForumReply(questionId, formData, formEl)
    });

    container.append(heading, list, form);
}

async function addForumReply(questionId, formData, form) {
    const reply = {
        author: clean(formData.get("author")),
        body: clean(formData.get("body")),
        createdAt: Date.now()
    };

    if (state.mode === "firebase") {
        const fb = state.firebase;
        await fb.addDoc(fb.collection(fb.db, "forumQuestions", questionId, "replies"), {
            ...reply,
            createdAt: fb.serverTimestamp()
        });
    } else {
        const replies = state.replies.get(questionId) || [];
        replies.push({ ...reply, id: crypto.randomUUID() });
        state.replies.set(questionId, replies);
        saveLocalState();
        renderQuestionReplies(questionId);
    }

    form.reset();
}

function createInlineForm(config) {
    const form = document.createElement("form");
    form.className = "inline-form";

    const author = document.createElement("input");
    author.name = config.authorName;
    author.type = "text";
    author.placeholder = config.authorPlaceholder;
    author.maxLength = 80;
    author.required = true;

    const body = document.createElement("input");
    body.name = config.bodyName;
    body.type = "text";
    body.placeholder = config.bodyPlaceholder;
    body.maxLength = 500;
    body.required = true;

    const button = document.createElement("button");
    button.type = "submit";
    button.textContent = config.buttonText;

    form.append(author, body, button);
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        setFormBusy(form, true);
        try {
            await config.onSubmit(new FormData(form), form);
        } finally {
            setFormBusy(form, false);
        }
    });

    return form;
}

function createMessage(message, className) {
    const item = document.createElement("div");
    item.className = className;

    const author = document.createElement("strong");
    author.textContent = message.author || PLACEHOLDER_TEXT;

    const time = document.createElement("time");
    time.dateTime = new Date(message.createdAt || Date.now()).toISOString();
    time.textContent = formatDate(message.createdAt);

    const body = document.createElement("p");
    body.textContent = message.body || PLACEHOLDER_TEXT;

    item.append(author, document.createTextNode(" · "), time, body);
    return item;
}

function emptyState() {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = PLACEHOLDER_TEXT;
    return empty;
}

function filterByQuery(items, keys) {
    if (!state.query) {
        return items;
    }

    return items.filter((item) => keys.some((key) => String(item[key] || "").toLowerCase().includes(state.query)));
}

function clean(value) {
    return String(value || "").trim();
}

function clear(element) {
    while (element.firstChild) {
        element.removeChild(element.firstChild);
    }
}

function setFormBusy(form, busy) {
    for (const field of form.elements) {
        field.disabled = busy;
    }
}

function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("load", () => resolve(reader.result));
        reader.addEventListener("error", () => reject(reader.error));
        reader.readAsDataURL(file);
    });
}

function formatDate(value) {
    if (!value) {
        return PLACEHOLDER_TEXT;
    }

    const date = typeof value === "number" ? new Date(value) : new Date(`${value}`);
    if (Number.isNaN(date.getTime())) {
        return PLACEHOLDER_TEXT;
    }

    return new Intl.DateTimeFormat("sl-SI", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric"
    }).format(date);
}

function cssEscape(value) {
    if (window.CSS?.escape) {
        return CSS.escape(value);
    }

    return String(value).replace(/["\\]/g, "\\$&");
}
