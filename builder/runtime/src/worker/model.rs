//! Rig retains both wire decoders and task routing. The worker can only ask
//! the host to stream the prepared model. It cannot choose a URL or headers.
use super::{Reply, Request, current};
use base64::{Engine, engine::general_purpose::STANDARD};
use bytes::Bytes;
use rig_core::http_client::{
    self as h, DynHttpClient, Error, HttpClientExt, LazyBody, MultipartForm, StreamingResponse,
};
use rig_core::wasm_compat::WasmCompatSend;

pub fn transport() -> DynHttpClient {
    if current().is_some() {
        DynHttpClient::new(Pipe)
    } else {
        rig_reqwest::shared()
    }
}

struct Pipe;
impl HttpClientExt for Pipe {
    fn send<T, U>(
        &self,
        _: http::Request<T>,
    ) -> impl Future<Output = h::Result<http::Response<LazyBody<U>>>> + WasmCompatSend + 'static
    where
        T: Into<Bytes> + WasmCompatSend,
        U: From<Bytes> + WasmCompatSend + 'static,
    {
        std::future::ready(Err(Error::StreamEnded))
    }
    fn send_multipart<U>(
        &self,
        _: http::Request<MultipartForm>,
    ) -> impl Future<Output = h::Result<http::Response<LazyBody<U>>>> + WasmCompatSend + 'static
    where
        U: From<Bytes> + WasmCompatSend + 'static,
    {
        std::future::ready(Err(Error::StreamEnded))
    }
    async fn send_streaming<T: Into<Bytes> + WasmCompatSend>(
        &self,
        req: http::Request<T>,
    ) -> h::Result<StreamingResponse> {
        let previous = req
            .headers()
            .get("x-switchyard-previous-target")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let body = serde_json::from_slice(&req.into_body().into()).map_err(Error::instance)?;
        let mut stream = current()
            .unwrap()
            .start(Request::Model { body, previous })
            .await
            .map_err(|_| Error::StreamEnded)?;
        let Some(Reply::Head {
            status,
            headers,
            error,
        }) = stream.incoming.recv().await
        else {
            return Err(Error::StreamEnded);
        };
        let status = http::StatusCode::from_u16(status).map_err(Error::instance)?;
        let mut response = http::Response::builder().status(status);
        for (name, value) in headers {
            response = response.header(name, value);
        }
        if !status.is_success() {
            return Err(Error::non_success_with_details(
                status,
                response.headers_ref().cloned().unwrap_or_default(),
                error,
            ));
        }
        let body = futures::stream::try_unfold(stream, |mut stream| async move {
            match stream.incoming.recv().await {
                Some(Reply::Data(value)) => Ok(Some((
                    Bytes::from(STANDARD.decode(value).map_err(Error::instance)?),
                    stream,
                ))),
                Some(Reply::End) => Ok(None),
                _ => Err(Error::StreamEnded),
            }
        });
        response
            .body(Box::pin(body) as h::BoxedStream)
            .map_err(Error::Protocol)
    }
}
