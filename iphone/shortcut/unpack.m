// Verify the signed package with Apple's Shortcuts importer and read its original workflow plist.
#import <Foundation/Foundation.h>
#import <dlfcn.h>

@interface ShortcutPackage : NSObject
- (instancetype)initWithSignedShortcutFileURL:(NSURL *)url;
- (id)extractShortcutFileRepresentationWithError:(NSError **)error;
@end

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 3 || !dlopen("/System/Library/PrivateFrameworks/WorkflowKit.framework/WorkflowKit", RTLD_NOW)) {
            return 1;
        }
        NSURL *source = [NSURL fileURLWithPath:@(argv[1])];
        ShortcutPackage *package = [[NSClassFromString(@"WFShortcutPackageFile") alloc] initWithSignedShortcutFileURL:source];
        NSError *error = nil;
        id file = [package extractShortcutFileRepresentationWithError:&error];
        NSData *data = [file data];
        if (!data || ![data writeToFile:@(argv[2]) options:NSDataWritingAtomic error:&error]) {
            NSLog(@"Could not verify or read signed shortcut: %@", error.localizedDescription);
            return 1;
        }
    }
    return 0;
}
