#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>
#import <IOKit/hidsystem/IOLLEvent.h>
extern void cadre_godot_view_warp(void *,double,double);

// Fixed test events injected into this probe's own AppKit window. This helper is
// only compiled with the explicit godot-embed-probe feature, never shipped by default.
static void events(NSView *surface,int phase) {
    NSWindow *window=surface.window;
    if (!window || surface.hidden) {fprintf(stderr,"PROBE_INPUT_NO_SURFACE\n");return;}
    [NSApp activateIgnoringOtherApps:YES];
    [window makeKeyAndOrderFront:nil];
    [window makeFirstResponder:surface];
    NSTimeInterval timestamp=NSProcessInfo.processInfo.systemUptime;
    if (phase>=2) {
        unsigned short code=phase==2?8:53;
        NSString *characters=phase==2?@"c":@"\033";
        for (int down=1;down>=0;down--) {
            [window sendEvent:[NSEvent keyEventWithType:down?NSEventTypeKeyDown:NSEventTypeKeyUp location:NSZeroPoint modifierFlags:phase==3?NSEventModifierFlagOption:0 timestamp:timestamp windowNumber:window.windowNumber context:nil characters:characters charactersIgnoringModifiers:characters isARepeat:NO keyCode:code]];
        }
        fprintf(stderr,"PROBE_AUTOMATED_INPUT_PHASE %d\n",phase);
        return;
    }
    if (phase==0) {
        NSPoint point=[surface convertPoint:NSMakePoint(MIN(400,surface.bounds.size.width/2),MIN(300,surface.bounds.size.height/2)) toView:nil];
        NSPoint local=[surface convertPoint:point fromView:nil];
        // Match the real cursor to this fixed click so AppKit tracking does not
        // send a contradictory mouseExited and release the held arrow key.
        cadre_godot_view_warp((__bridge void *)surface,local.x,surface.bounds.size.height-local.y);
        float scale=1;for (NSScreen *screen in NSScreen.screens) scale=MAX(scale,screen.backingScaleFactor);
        fprintf(stderr,"PROBE_POINTER_EXPECTED points_x=%.4f points_y=%.4f pixels_x=%.4f pixels_y=%.4f width=%.4f height=%.4f scale=%.1f\n",local.x,surface.bounds.size.height-local.y,local.x*scale,(surface.bounds.size.height-local.y)*scale,surface.bounds.size.width,surface.bounds.size.height,scale);
        for (int down=1;down>=0;down--) {
            NSEvent *event=[NSEvent mouseEventWithType:down?NSEventTypeLeftMouseDown:NSEventTypeLeftMouseUp location:point modifierFlags:0 timestamp:timestamp windowNumber:window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:down];
            [window sendEvent:event];
        }
    }
    NSEvent *right=[NSEvent keyEventWithType:phase==0?NSEventTypeKeyDown:NSEventTypeKeyUp location:NSZeroPoint modifierFlags:0 timestamp:timestamp windowNumber:window.windowNumber context:nil characters:@"\uF703" charactersIgnoringModifiers:@"\uF703" isARepeat:NO keyCode:124];
    [window sendEvent:right];
    if (phase==1) {
        for (int down=1;down>=0;down--) {
            [window sendEvent:[NSEvent keyEventWithType:down?NSEventTypeKeyDown:NSEventTypeKeyUp location:NSZeroPoint modifierFlags:0 timestamp:timestamp windowNumber:window.windowNumber context:nil characters:@"a" charactersIgnoringModifiers:@"a" isARepeat:NO keyCode:0]];
        }
    }
    if (phase==1) {
        const unsigned short codes[]={56,60,56,60};
        const NSEventModifierFlags flags[]={NSEventModifierFlagShift|NX_DEVICELSHIFTKEYMASK,NSEventModifierFlagShift|NX_DEVICELSHIFTKEYMASK|NX_DEVICERSHIFTKEYMASK,NSEventModifierFlagShift|NX_DEVICERSHIFTKEYMASK,0};
        for (int i=0;i<4;i++) {
            [surface flagsChanged:[NSEvent keyEventWithType:NSEventTypeFlagsChanged location:NSZeroPoint modifierFlags:flags[i] timestamp:timestamp windowNumber:window.windowNumber context:nil characters:@"" charactersIgnoringModifiers:@"" isARepeat:NO keyCode:codes[i]]];
        }
        for (int button=3;button<=4;button++) for (int down=1;down>=0;down--) {
            // Construct a fixed event object; never post an OS-wide input event.
            CGEventRef raw=CGEventCreateMouseEvent(NULL,down?kCGEventOtherMouseDown:kCGEventOtherMouseUp,CGPointMake(0,0),(CGMouseButton)button);
            NSEvent *event=[NSEvent eventWithCGEvent:raw];
            if (down) [surface otherMouseDown:event]; else [surface otherMouseUp:event];
            CFRelease(raw);
        }
    }
    fprintf(stderr,"PROBE_AUTOMATED_INPUT_PHASE %d\n",phase);
    if (phase==1) {
        NSString *path=NSProcessInfo.processInfo.environment[@"CADRE_GODOT_PROBE_SCREENSHOT"];
        if (path.length) dispatch_after(dispatch_time(DISPATCH_TIME_NOW,2*NSEC_PER_SEC),dispatch_get_main_queue(),^{
            NSTask *capture=[NSTask new];
            capture.executableURL=[NSURL fileURLWithPath:@"/usr/sbin/screencapture"];
            capture.arguments=@[@"-x",@"-l",@(window.windowNumber).stringValue,path];
            NSError *error=nil;
            if (![capture launchAndReturnError:&error]) NSLog(@"PROBE_SCREENSHOT_FAILED %@",error);
        });
    }
}

void cadre_godot_probe_begin(void *viewPtr) {
    __weak NSView *surface=(__bridge NSView *)viewPtr;
    for (int phase=0;phase<=3;phase++) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(3+phase)*NSEC_PER_SEC),dispatch_get_main_queue(),^{
            NSView *view=surface;
            if (view) {
                [NSApp activateIgnoringOtherApps:YES];[view.window makeKeyAndOrderFront:nil];
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW,150*NSEC_PER_MSEC),dispatch_get_main_queue(),^{events(view,phase);});
            }
        });
    }
}

@interface CadreGodotProbeMessages : NSObject <WKScriptMessageHandler>
@property(weak) WKWebView *webview;
@end
@implementation CadreGodotProbeMessages
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.body isKindOfClass:NSDictionary.class]) return;
    NSString *stage=message.body[@"stage"];
    if (![stage isKindOfClass:NSString.class] || stage.length>40) return;
    NSData *json=[NSJSONSerialization dataWithJSONObject:message.body options:0 error:nil];
    if (json.length<16000) fprintf(stderr,"PACKAGED_PROBE %s\n",[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
    NSWindow *window=self.webview.window;
    NSRect web=[self.webview convertRect:self.webview.bounds toView:window.contentView];
    fprintf(stderr,"PACKAGED_LAYOUT stage=%s content=%s webbounds=%s layout=%s safe_top=%.2f content_class=%s content_flip=%d\n",stage.UTF8String,NSStringFromRect(window.contentView.bounds).UTF8String,NSStringFromRect(self.webview.bounds).UTF8String,NSStringFromRect(window.contentLayoutRect).UTF8String,self.webview.safeAreaInsets.top,NSStringFromClass(window.contentView.class).UTF8String,window.contentView.isFlipped);
    fprintf(stderr,"PACKAGED_WEBVIEW_RECT stage=%s x=%.2f y=%.2f width=%.2f height=%.2f flipped=%d\n",stage.UTF8String,web.origin.x,window.contentView.bounds.size.height-NSMaxY(web),web.size.width,web.size.height,self.webview.isFlipped);
    for (NSView *view in window.contentView.subviews) {
        if ([view isKindOfClass:NSClassFromString(@"CadreGodotView")]) {
            fprintf(stderr,"PACKAGED_NATIVE_RECT stage=%s hidden=%d x=%.2f y=%.2f width=%.2f height=%.2f scale=%.1f focus=%d context=%u\n",stage.UTF8String,view.hidden,view.frame.origin.x,window.contentView.bounds.size.height-NSMaxY(view.frame),view.frame.size.width,view.frame.size.height,window.backingScaleFactor,window.firstResponder==view,[[[view valueForKey:@"host"] valueForKey:@"contextId"] unsignedIntValue]);
        }
    }
    if ([stage isEqualToString:@"move-resize"]) {
        NSRect frame=window.frame;frame.origin.x+=40;frame.origin.y+=30;frame.size.width-=80;frame.size.height-=40;
        [window setFrame:frame display:YES];
    }
    NSSet *screens=[NSSet setWithArray:@[@"3d-running",@"menu-open",@"tab-hidden",@"tab-restored",@"move-resize",@"2d-running",@"error"]];
    if ([screens containsObject:stage]) {
        NSString *path=[@"/private/tmp/cadre-godot-play-evidence/packaged/" stringByAppendingFormat:@"%@.png",stage];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,150*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            NSTask *capture=[NSTask new];
            capture.executableURL=[NSURL fileURLWithPath:@"/usr/sbin/screencapture"];
            capture.arguments=@[@"-x",@"-l",@(window.windowNumber).stringValue,path];
            [capture launchAndReturnError:nil];
        });
    }
}
@end

void cadre_godot_packaged_probe_install(void *viewPtr,const uint8_t *source,size_t length) {
    WKWebView *webview=(__bridge WKWebView *)viewPtr;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC),dispatch_get_main_queue(),^{
        [NSApp activateIgnoringOtherApps:YES];[webview.window makeKeyAndOrderFront:nil];
    });
    CadreGodotProbeMessages *messages=[CadreGodotProbeMessages new];messages.webview=webview;
    [webview.configuration.userContentController addScriptMessageHandler:messages name:@"cadreGodotProbe"];
    NSString *script=[[NSString alloc] initWithBytes:source length:length encoding:NSUTF8StringEncoding];
    [webview.configuration.userContentController addUserScript:[[WKUserScript alloc] initWithSource:script injectionTime:WKUserScriptInjectionTimeAtDocumentEnd forMainFrameOnly:NO]];
    [webview evaluateJavaScript:script completionHandler:nil];
}
