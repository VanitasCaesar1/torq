require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

# The part of react-native-torq an app target imports: Swift only, with no C++ and no Nitro types in its interface
# (the Nitro module's public headers pull in NitroModules C++ headers that the app target cannot resolve). It holds the
# store, the store queue and the fatal handlers. The pod ReactNativeTorq depends on it.
Pod::Spec.new do |s|
  s.name         = "ReactNativeTorqLoader"
  s.version      = package["version"]
  s.summary      = "The load-time half of react-native-torq: Torq.bundleURL()."
  s.homepage     = package["homepage"]
  s.license      = package["license"]
  s.authors      = "Torq"

  s.platforms    = { :ios => min_ios_version_supported }
  s.source       = { :git => package["repository"]["url"], :tag => "#{s.version}" }

  s.source_files = "ios/loader/**/*.swift"
  s.swift_version = "5.0"

  s.dependency "React-Core"
end
