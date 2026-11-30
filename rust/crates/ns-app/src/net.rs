//! The shell's HTTP client: every request it makes (updates, the extension
//! store, favicons, notification images) goes through here, over `ureq` and
//! its rustls TLS, so callers name a URL, a timeout and a size cap — never
//! the library. Blocking: worker threads only.

use std::{io::Read, time::Duration};

/// A GET request being built.
pub struct Get<'a> {
    url: &'a str,
    timeout: Duration,
    headers: Vec<(&'static str, String)>,
}

/// A GET of `url` that fails if it has not finished (body included) within
/// `timeout`.
pub fn get(url: &str, timeout: Duration) -> Get<'_> {
    Get { url, timeout, headers: Vec::new() }
}

impl Get<'_> {
    pub fn header(mut self, name: &'static str, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    pub fn user_agent(self, ua: impl Into<String>) -> Self {
        self.header("User-Agent", ua)
    }

    /// Send it. A status other than 2xx is an error, as a failed connection is.
    pub fn send(self) -> Result<Response, String> {
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(self.timeout)).build().into();
        let mut req = agent.get(self.url);
        for (k, v) in &self.headers {
            req = req.header(*k, v);
        }
        req.call().map(Response).map_err(|e| e.to_string())
    }
}

/// A response whose body has not been read yet.
pub struct Response(ureq::http::Response<ureq::Body>);

impl Response {
    pub fn status(&self) -> u16 {
        self.0.status().as_u16()
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.0.headers().get(name).and_then(|v| v.to_str().ok())
    }

    /// The body, refused when it is longer than `limit` bytes.
    pub fn bytes(mut self, limit: u64) -> Result<Vec<u8>, String> {
        self.0.body_mut().with_config().limit(limit).read_to_vec().map_err(|e| e.to_string())
    }

    /// [`bytes`](Self::bytes), calling `progress(got, total)` as it arrives
    /// (`total` is 0 when the server does not say).
    pub fn bytes_with_progress(mut self, limit: u64, mut progress: impl FnMut(u64, u64)) -> Result<Vec<u8>, String> {
        let total = self.0.body().content_length().unwrap_or(0);
        let mut reader = self.0.body_mut().with_config().limit(limit).reader();
        let mut out = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = reader.read(&mut chunk).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            out.extend_from_slice(&chunk[..n]);
            progress(out.len() as u64, total);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    use super::*;

    /// Serve one canned response per connection, for `n` connections; each
    /// request's head is sent back on the returned channel.
    fn serve(n: usize, response: impl Fn(&str) -> Vec<u8> + Send + 'static) -> (String, std::sync::mpsc::Receiver<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten().take(n) {
                let mut req = [0u8; 4096];
                let k = s.read(&mut req).unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..k]).into_owned();
                let _ = s.write_all(&response(&head));
                let _ = tx.send(head);
            }
        });
        (base, rx)
    }

    fn reply(status: &str, body: &[u8]) -> Vec<u8> {
        [format!("HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes(), body].concat()
    }

    const T: Duration = Duration::from_secs(5);

    #[test]
    fn gets_a_body_with_headers_and_progress() {
        let (base, seen) = serve(2, |head| if head.starts_with("GET /a ") { reply("200 OK", b"hello") } else { reply("404 Not Found", b"") });
        let r = get(&format!("{base}/a"), T).user_agent("Northstar/test").header("Accept", "text/plain").send().unwrap();
        assert_eq!((r.status(), r.header("content-type")), (200, Some("text/plain")));
        let mut calls = Vec::new();
        assert_eq!(r.bytes_with_progress(1024, |got, total| calls.push((got, total))).unwrap(), b"hello");
        assert_eq!(calls.last(), Some(&(5, 5)));
        let head = seen.recv().unwrap().to_ascii_lowercase();
        assert!(head.contains("user-agent: northstar/test") && head.contains("accept: text/plain"), "{head}");
        assert!(get(&format!("{base}/missing"), T).send().is_err(), "a 404 is an error");
    }

    #[test]
    fn a_body_over_the_limit_is_refused() {
        let (base, _) = serve(2, |_| reply("200 OK", &[b'x'; 100]));
        assert!(get(&base, T).send().unwrap().bytes(10).is_err());
        assert_eq!(get(&base, T).send().unwrap().bytes(100).unwrap().len(), 100);
    }

    #[test]
    fn a_slow_server_times_out() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        // Accepts, then never answers.
        let hold = std::thread::spawn(move || {
            let conn = listener.accept();
            std::thread::sleep(Duration::from_secs(2));
            drop(conn);
        });
        let started = std::time::Instant::now();
        assert!(get(&base, Duration::from_millis(300)).send().is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        let _ = hold.join();
    }
}
