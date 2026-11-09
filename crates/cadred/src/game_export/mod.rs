//! Local review/export service. Native filesystem capture currently supports macOS.
#[cfg(target_os = "macos")]
mod capture;
#[cfg(target_os = "macos")]
mod glb;
#[cfg(target_os = "macos")]
mod native;
#[cfg(target_os = "macos")]
mod phone;
#[cfg(target_os = "macos")]
mod reachability;
#[cfg(target_os = "macos")]
mod slim;
#[cfg(target_os = "macos")]
mod touch;
#[cfg(target_os = "macos")]
pub use native::{Router, PLUGIN_ID};
#[cfg(not(target_os = "macos"))]
pub use unsupported::{Router, PLUGIN_ID};

#[cfg(not(target_os = "macos"))]
mod unsupported {
    use cadre_fs::ReplyContext;
    use cadre_protocol::generated::PluginCall;
    use std::sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    };
    pub const PLUGIN_ID: &str = "cadre.game-export";
    #[derive(Clone)]
    pub struct Router(Arc<AtomicU64>);
    impl Router {
        pub fn new(_: crate::asset_studio::StudioAuthorizer) -> Self {
            Self(Arc::new(AtomicU64::new(0)))
        }
    }
    impl crate::plugins::ServicePlugin for Router {
        fn generation(&self) -> u64 {
            self.0.load(Ordering::SeqCst)
        }
        fn set_enabled(&self, _: bool) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
        fn handle_authorized(
            &self,
            call: PluginCall,
            ctx: Arc<dyn ReplyContext>,
            _: u64,
        ) -> futures::future::BoxFuture<'static, ()> {
            Box::pin(async move {
                crate::asset_studio::router::reply(
                    ctx.as_ref(),
                    &call,
                    Err(crate::asset_studio::StudioError::recoverable(
                        "PLATFORM_UNSUPPORTED",
                        "Game Export currently requires the macOS desktop.",
                    )),
                );
            })
        }
        fn refuse(&self, ctx: &dyn ReplyContext, call: &PluginCall, message: &str) {
            crate::asset_studio::router::reply_unroutable(ctx, call, message);
        }
    }
}
