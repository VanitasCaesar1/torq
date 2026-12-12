require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

# The app imports ReactNativeTorqLoader, a second pod in this package. React Native autolinking finds one podspec per
# package, and a podspec cannot point a dependency at a local path, so CocoaPods would not find the loader. While
# autolinking reads this file inside the Podfile, this adds the loader to the app target the same way autolinking adds
# this pod: `pod 'ReactNativeTorqLoader', :path => <this folder>`. The Podfile needs no edit.
torq_link_loader = lambda do
  next unless defined?(Pod::Podfile)
  next unless caller.any? { |line| line.include?('autolinking.rb') }
  podfile = ObjectSpace.each_object(Pod::Podfile).find { |p| p.defined_in_file }
  target = podfile && podfile.send(:current_target_definition)
  next if target.nil? || target.abstract?
  next if target.dependencies.any? { |d| d.name.split('/').first == 'ReactNativeTorqLoader' }
  path = Pathname.new(__dir__).relative_path_from(podfile.defined_in_file.dirname).to_path
  podfile.pod('ReactNativeTorqLoader', :path => path)
end
torq_link_loader.call

# From the module template of react-native-nitro-modules 0.37.2.
Pod::Spec.new do |s|
  s.name         = "ReactNativeTorq"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = package["homepage"]
  s.license      = package["license"]
  s.authors      = "Torq"

  s.platforms    = { :ios => min_ios_version_supported }
  s.source       = { :git => package["repository"]["url"], :tag => "#{s.version}" }

  # Only the module itself: ios/loader belongs to ReactNativeTorqLoader.
  s.source_files = "ios/*.swift"

  # An empty resource bundle that the script phase below fills with torq-binary.json, as expo-updates does with
  # EXUpdates.bundle (EXUpdates.podspec, MIT). The app copies it into the product.
  s.resource_bundles = { 'ReactNativeTorq' => [] }

  load 'nitrogen/generated/ios/ReactNativeTorq+autolinking.rb'
  add_nitrogen_files(s)

  install_modules_dependencies(s)
  s.dependency "ReactNativeTorqLoader"

  # The step reads the project outside the pod, so it needs user-script sandboxing off for this target.
  s.pod_target_xcconfig = (s.attributes_hash['pod_target_xcconfig'] || {}).merge({
    'ENABLE_USER_SCRIPT_SANDBOXING' => 'NO',
  })

  s.script_phase = {
    :name => 'Torq: write identity resource',
    :execution_position => :before_compile,
    :always_out_of_date => '1',
    :script => <<-'SCRIPT'
set -e
flags=" $SWIFT_ACTIVE_COMPILATION_CONDITIONS $GCC_PREPROCESSOR_DEFINITIONS "
case "$flags" in *" DEBUG "*|*" DEBUG=1 "*) exit 0;; esac
[ -f "$PODS_ROOT/../.xcode.env" ] && . "$PODS_ROOT/../.xcode.env"
[ -f "$PODS_ROOT/../.xcode.env.local" ] && . "$PODS_ROOT/../.xcode.env.local"
export PATH="$(dirname "${NODE_BINARY:-$(command -v node)}"):$PATH"
node "$PODS_TARGET_SRCROOT/scripts/torq-binary.mjs" --platform ios --root "$PODS_ROOT/../.." \
  --out "$CONFIGURATION_BUILD_DIR/ReactNativeTorq.bundle"
SCRIPT
  }
end
