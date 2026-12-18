// Pilot feedback. The client generates a fresh submission key and keeps it across retries.
migration 1 "feedback" {
  CREATE TABLE feedback(id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), comment TEXT NOT NULL)
}

type Submission {
  Submission(token: Token, rating: Rating, comment: Comment)
}
type Token = View where len(self) >= 16 and len(self) <= 80
type Rating = Int where self >= 1 and self <= 5
type Comment = View where len(self) <= 1024
type Entry { Entry(id: Int, rating: Int, comment: View) }

fn handle(raw: View, db: Sql, dice: Entropy) -> Response {
  match request(raw) {
    Request(method: Get, path: "/") -> page()
    Request(method: Post, path: "/submit", body) -> match submit(body: form_json(form: body)) {
      Response(status: 201) -> thanks()
      Response(status: 204) -> thanks()
      other -> other
    }
    Request(method: Post, path: "/feedback", body) -> submit(body)
    Request(method: Get, path: "/feedback", caller: Operator) -> write_rows(
      out: buf(),
      rows: sql_all(row: Entry, query: "SELECT * FROM feedback ORDER BY id DESC LIMIT 50")
    )
      |> respond_as(status: 200, content: Json)
    Request(method: Get, path: "/feedback") -> empty(status: 403)
    _ -> empty(status: 404)
  }
}

fn submit(body: View) -> Response uses db {
  let Ok(value: Submission(token, rating, comment)) = decode(json: body, as: Submission) else {
    Err(error) -> problem(status: 400, detail: error)
  }
  let 1 = sql_exec(
    query: "INSERT INTO feedback(token, rating, comment) VALUES (:token, :rating, :comment) \
        ON CONFLICT(token) DO NOTHING",
    token,
    rating,
    comment
  ) else {
    _ -> match sql_first(row: Entry, query: "SELECT * FROM feedback WHERE token = :token", token) {
      Some(value) if value.rating == rating and value.comment == comment -> empty(status: 204)
      _ -> empty(status: 409)
    }
  }
  empty(status: 201)
}

invariant "ratings are in range" {
  SELECT id FROM feedback WHERE rating < 1 OR rating > 5
}

fn page() -> Response uses dice {
  let token = "feedback-form-\(random())-\(random())"
  buf()
    |> append(view: "<!doctype html><meta charset=utf-8><meta name=viewport \
        content='width=device-width,initial-scale=1'><title>Feedback</title>")
    |> append(view: "<style>body{font:1.1rem/1.5 system-ui;margin:8vh \
        auto;padding:1rem;max-width:32rem;color:#163c38;background:#faf9f3}input,textarea,button{display:block;margin:.4rem 0 1.4rem;padding:.6rem;font:inherit}textarea{width:90%}button{background:#126358;color:white;border:0;border-radius:.4rem}</style>")
    |> append(view: "<h1>How did it go?</h1><form method=post action=submit><input type=hidden \
        name=token value='\(token)'>")
    |> append(view: "<label>Rating (1 poor to 5 excellent)<input type=number name=rating min=1 \
        max=5 required></label>")
    |> append(view: "<label>What could we improve? Please omit personal details.<textarea \
        name=comment rows=4 maxlength=250></textarea></label><button>Send feedback</button></form>")
    |> respond_as(status: 200, content: Html)
    |> header(name: "cache-control", value: "no-store")
}

fn thanks() -> Response {
  buf() |> append(view: "Thank you. Your feedback was recorded.") |> respond(status: 200)
}

fn field(form: View, name: View) -> View {
  match form_field(body: form, name) {
    Some(value) -> value
    None -> ""
  }
}

fn form_json(form: View) -> View {
  let rating = match field(form, name: "rating") {
    decimal(n) -> n
    _ -> 0
  }
  freeze(buf: buf() |> append(view: "{\"token\":") |> write_json_string(
    text: field(form, name: "token")
  ) |> append(view: ",\"rating\":\(rating),\"comment\":") |> write_json_string(
    text: field(form, name: "comment")
  ) |> append(view: "}"))
}
